/**
 * Root Vercel entrypoint (zero-config Express + WebSocket detection).
 * Exports the HTTP server with the WebSocketServer (/ws/call) attached.
 * Local development continues to work via `npm start` (`node server/index.js`).
 */

import { app, server } from "./server/index.js";

export { app, server };
export default server;
