import { Server } from 'socket.io';
import tokenService from '../modules/auth/token.service.js';
import authRepository from '../modules/auth/auth.repository.js';
import boardRepository from '../modules/board/board.repository.js';
import workspaceRepository from '../modules/workspace/workspace.repository.js';
import { getWorkspaceRole, isWorkspaceViewer, canViewBoard } from '../modules/board/board.utils.js';
import logger from '../utils/logger.js';

let io;
// In-memory board presence: boardId -> Map<socketId, userPresence>
const boardPresenceMap = new Map();

/**
 * Initializes the Socket.io server with the default in-memory adapter.
 * Handles user authentication via cookie/Authorization headers and tracks presence.
 */
export function initSocket(server) {
  io = new Server(server, {
    cors: {
      origin: process.env.ALLOWED_ORIGINS ? process.env.ALLOWED_ORIGINS.split(',') : 'http://localhost:5173',
      credentials: true,
    },
  });

  // Middleware to authenticate WebSocket connection
  io.use(async (socket, next) => {
    try {
      let token;

      // Extract from Cookie header
      const cookieHeader = socket.handshake.headers.cookie;
      if (cookieHeader) {
        const cookies = Object.fromEntries(
          cookieHeader.split(';').map((cookie) => {
            const [key, ...val] = cookie.trim().split('=');
            return [key, decodeURIComponent(val.join('='))];
          })
        );
        token = cookies[process.env.JWT_ACCESS_COOKIE_NAME || 'accessToken'];
      }

      // Fallback to Authorization Header
      if (!token) {
        const authHeader = socket.handshake.headers.authorization;
        if (authHeader && authHeader.startsWith('Bearer ')) {
          token = authHeader.split(' ')[1];
        }
      }

      if (!token) {
        return next(new Error('Authentication error: Access token missing'));
      }

      // Verify the Access Token
      const decoded = tokenService.verifyToken(token, process.env.JWT_ACCESS_SECRET);

      // Ensure user exists and is active
      const user = await authRepository.findUserById(decoded.sub);
      if (!user || !user.isActive) {
        return next(new Error('Authentication error: User inactive or not found'));
      }

      // Attach user details to socket object
      socket.user = {
        _id: user._id.toString(),
        email: user.email,
        name: user.fullName || user.name || 'Unknown User',
        avatarUrl: user.avatarUrl,
      };

      next();
    } catch (err) {
      logger.error('WebSocket connection authentication failed', { error: err.message });
      next(new Error('Authentication error: Invalid token'));
    }
  });

  io.on('connection', (socket) => {
    logger.info(`WebSocket client connected: ${socket.user.name} (id=${socket.id})`);

    // Join private room for user-specific pushes
    socket.join(`user:${socket.user._id}`);

    // Listen for client joining a workspace
    socket.on('workspace:join', async (workspaceId) => {
      try {
        const workspace = await workspaceRepository.findWorkspaceById(workspaceId);
        if (!workspace) {
          socket.emit('error', { message: 'Workspace not found' });
          return;
        }

        const role = getWorkspaceRole(workspace, socket.user._id);
        if (!isWorkspaceViewer(role)) {
          socket.emit('error', { message: 'Unauthorized to join workspace room' });
          return;
        }

        socket.join(`workspace:${workspaceId}`);
        logger.info(`User ${socket.user.name} joined workspace room: workspace:${workspaceId}`);
      } catch (err) {
        logger.error(`Error joining workspace room: ${err.message}`);
        socket.emit('error', { message: 'Internal server error joining workspace room' });
      }
    });

    // Listen for client leaving a workspace
    socket.on('workspace:leave', async (workspaceId) => {
      socket.leave(`workspace:${workspaceId}`);
      logger.info(`User ${socket.user.name} left workspace room: workspace:${workspaceId}`);
    });

    // Listen for client joining a board
    socket.on('board:join', async (boardId) => {
      try {
        const board = await boardRepository.findBoardById(boardId);
        if (!board) {
          socket.emit('error', { message: 'Board not found' });
          return;
        }

        const workspace = await workspaceRepository.findWorkspaceById(board.workspaceId);
        if (!workspace) {
          socket.emit('error', { message: 'Workspace not found for this board' });
          return;
        }

        const role = getWorkspaceRole(workspace, socket.user._id);
        if (!isWorkspaceViewer(role) || !canViewBoard({ board, userRole: role, userId: socket.user._id })) {
          socket.emit('error', { message: 'Unauthorized to join board room' });
          return;
        }

        socket.join(`board:${boardId}`);
        logger.info(`User ${socket.user.name} joined board room: board:${boardId}`);

        const userPresence = {
          userId: socket.user._id,
          name: socket.user.name,
          avatarUrl: socket.user.avatarUrl,
        };

        // Add user to the in-memory presence map
        if (!boardPresenceMap.has(boardId)) {
          boardPresenceMap.set(boardId, new Map());
        }
        boardPresenceMap.get(boardId).set(socket.id, userPresence);

        // Emit updated board presence
        const members = getBoardPresence(boardId);
        io.to(`board:${boardId}`).emit('board:presence', { boardId, members });
      } catch (err) {
        logger.error(`Error joining board room: ${err.message}`);
        socket.emit('error', { message: 'Internal server error joining board room' });
      }
    });

    // Listen for client leaving a board
    socket.on('board:leave', async (boardId) => {
      try {
        socket.leave(`board:${boardId}`);
        logger.info(`User ${socket.user.name} left board room: board:${boardId}`);

        const boardMap = boardPresenceMap.get(boardId);
        if (boardMap) {
          boardMap.delete(socket.id);
          if (boardMap.size === 0) boardPresenceMap.delete(boardId);
        }

        const members = getBoardPresence(boardId);
        io.to(`board:${boardId}`).emit('board:presence', { boardId, members });
      } catch (err) {
        logger.error(`Error leaving board room: ${err.message}`);
      }
    });

    // Handle WebSocket disconnection
    socket.on('disconnecting', async () => {
      logger.info(`WebSocket client disconnecting: ${socket.user.name} (id=${socket.id})`);

      // Clean up presence across all rooms the socket was part of
      const rooms = Array.from(socket.rooms);
      for (const room of rooms) {
        if (room.startsWith('board:')) {
          const boardId = room.split(':')[1];
          try {
            const boardMap = boardPresenceMap.get(boardId);
            if (boardMap) {
              boardMap.delete(socket.id);
              if (boardMap.size === 0) boardPresenceMap.delete(boardId);
            }
            const members = getBoardPresence(boardId);
            io.to(`board:${boardId}`).emit('board:presence', { boardId, members });
          } catch (err) {
            logger.error(`Error cleaning up presence on disconnect: ${err.message}`);
          }
        }
      }
    });

    socket.on('disconnect', () => {
      logger.info(`WebSocket client disconnected: ${socket.user.email || socket.id}`);
    });
  });

  return io;
}

/**
 * Helper to fetch all users currently active on a board (deduplicated by userId).
 */
function getBoardPresence(boardId) {
  const boardMap = boardPresenceMap.get(boardId);
  if (!boardMap) return [];
  const uniqueMembers = {};
  for (const member of boardMap.values()) {
    uniqueMembers[member.userId] = member;
  }
  return Object.values(uniqueMembers);
}

/**
 * Accessor for the active Socket.io server instance.
 */
export function getIO() {
  if (!io) {
    throw new Error('Socket.io has not been initialized');
  }
  return io;
}

/**
 * Helper to emit events to all clients inside a board room.
 */
export function emitToBoard(boardId, event, data) {
  if (io) {
    io.to(`board:${boardId}`).emit(event, data);
  }
}

/**
 * Helper to emit events to all clients inside a workspace room.
 */
export function emitToWorkspace(workspaceId, event, data) {
  if (io) {
    io.to(`workspace:${workspaceId}`).emit(event, data);
  }
}

/**
 * Helper to push private notifications to a specific user's room.
 */
export function emitToUser(userId, event, data) {
  if (io) {
    io.to(`user:${userId}`).emit(event, data);
  }
}
