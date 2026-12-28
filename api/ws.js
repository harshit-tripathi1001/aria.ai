/**
 * Vercel Function (Fluid compute) for WebSocket voice calls (/ws/call).
 * Matches the official Vercel docs pattern for `ws` WebSocketServer.
 */

import http from "node:http";
import { attachWsServer } from "../server/index.js";

const wsServer = http.createServer();
attachWsServer(wsServer);

export default wsServer;
