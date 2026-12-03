import type { Server as SocketIOServer } from "socket.io";

// Holds a module-level reference to the Socket.IO server instance so other
// modules (e.g. statsController) can read live connection info without
// importing server.ts directly, which would create a circular import.
let ioInstance: SocketIOServer | null = null;

export const setSocketServer = (io: SocketIOServer): void => {
  ioInstance = io;
};

export const getActiveUserCount = (): number => {
  return ioInstance ? ioInstance.engine.clientsCount : 0;
};

// ---- Who is scoring a match (for the private stream-overlay link) ---------
// A scorer's app tells the server which signed-in account it belongs to
// (SOCKET_AUTH). The account scoring a match is its "owner": only that
// account (on any device) can get the match's overlay key.
const socketUsers = new Map<string, string>();
const gameOwners = new Map<string, string>();

export const setSocketUser = (socketId: string, userId: string | null): void => {
  if (userId) socketUsers.set(socketId, userId);
  else socketUsers.delete(socketId);
};

export const getSocketUser = (socketId: string): string | undefined => socketUsers.get(socketId);

export const setGameOwner = (gameId: string, userId: string | null): void => {
  if (userId) gameOwners.set(gameId, userId);
  else gameOwners.delete(gameId);
};

export const getGameOwner = (gameId: string): string | undefined => gameOwners.get(gameId);
