"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.getGameOwner = exports.setGameOwner = exports.getSocketUser = exports.setSocketUser = exports.getActiveUserCount = exports.setSocketServer = void 0;
// Holds a module-level reference to the Socket.IO server instance so other
// modules (e.g. statsController) can read live connection info without
// importing server.ts directly, which would create a circular import.
let ioInstance = null;
const setSocketServer = (io) => {
    ioInstance = io;
};
exports.setSocketServer = setSocketServer;
const getActiveUserCount = () => {
    return ioInstance ? ioInstance.engine.clientsCount : 0;
};
exports.getActiveUserCount = getActiveUserCount;
// ---- Who is scoring a match (for the private stream-overlay link) ---------
// A scorer's app tells the server which signed-in account it belongs to
// (SOCKET_AUTH). The account scoring a match is its "owner": only that
// account (on any device) can get the match's overlay key.
const socketUsers = new Map();
const gameOwners = new Map();
const setSocketUser = (socketId, userId) => {
    if (userId)
        socketUsers.set(socketId, userId);
    else
        socketUsers.delete(socketId);
};
exports.setSocketUser = setSocketUser;
const getSocketUser = (socketId) => socketUsers.get(socketId);
exports.getSocketUser = getSocketUser;
const setGameOwner = (gameId, userId) => {
    if (userId)
        gameOwners.set(gameId, userId);
    else
        gameOwners.delete(gameId);
};
exports.setGameOwner = setGameOwner;
const getGameOwner = (gameId) => gameOwners.get(gameId);
exports.getGameOwner = getGameOwner;
//# sourceMappingURL=socketState.js.map