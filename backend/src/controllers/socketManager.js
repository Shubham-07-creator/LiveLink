import { Server } from "socket.io";
import jwt from "jsonwebtoken";

const JWT_SECRET = process.env.JWT_SECRET || "LiveLinkSuperSecretJWTKey12345";
const MAX_ROOM_PARTICIPANTS = parseInt(process.env.MAX_ROOM_PARTICIPANTS, 10) || 4;

let connections = {};
let messages = {};
let timeOnline = {};
let userNames = {};
let userAvatars = {};

// Fast O(1) reverse lookup: socket.id -> room code
const socketToRoom = new Map();

// Host Controls & Waiting Room State
let roomHosts = {};
let roomLocked = {};
let manualLocks = {}; // Tracks explicit host locks vs automatic private-room capacity locks
let waitingRooms = {};
let admittedUsers = {}; // path -> Set<socketId> (Server-verified waiting room admissions)
let userMediaStates = {}; // socketId -> { audioEnabled: boolean, videoEnabled: boolean }
let roomPermissions = {}; // path -> { allowScreenShare: boolean, allowChat: boolean }
let activePresenters = {}; // path -> socketId (Only one screen presenter at a time)
let roomAiSummaryEnabled = {}; // path -> boolean (Step 9: Optional Gemini AI summary, off by default)

// Join rate limiter tracking (max 20 join attempts per minute per IP)
const joinAttempts = new Map();
const isJoinRateLimited = (ip) => {
    if (process.env.NODE_ENV === "test") return false;
    const now = Date.now();
    const timestamps = joinAttempts.get(ip) || [];
    const recent = timestamps.filter(t => now - t < 60000);
    if (recent.length >= 20) return true;
    recent.push(now);
    joinAttempts.set(ip, recent);
    return false;
};

// Per-socket chat flood rate limiter (max 25 messages per 10 seconds per socket)
const chatTimestamps = new Map();
const isChatRateLimited = (socketId) => {
    const now = Date.now();
    const timestamps = chatTimestamps.get(socketId) || [];
    const recent = timestamps.filter(t => now - t < 10000);
    if (recent.length >= 25) return true;
    recent.push(now);
    chatTimestamps.set(socketId, recent);
    return false;
};

// Periodic cleanup of rate limiter maps to prevent memory leak
setInterval(() => {
    const now = Date.now();
    for (const [ip, timestamps] of joinAttempts.entries()) {
        const active = timestamps.filter(t => now - t < 60000);
        if (active.length === 0) {
            joinAttempts.delete(ip);
        } else {
            joinAttempts.set(ip, active);
        }
    }
    for (const [sid, timestamps] of chatTimestamps.entries()) {
        const active = timestamps.filter(t => now - t < 10000);
        if (active.length === 0) {
            chatTimestamps.delete(sid);
        } else {
            chatTimestamps.set(sid, active);
        }
    }
}, 5 * 60 * 1000).unref();

export const connectToSocket = (server) => {
    // Step 6: Socket.IO fixed CORS allowlist from env (CLIENT_URLS, comma separated). Never reflect request origin.
    const envRaw = process.env.CLIENT_URLS || process.env.CLIENT_URL || "http://localhost:3000";
    const allowedOrigins = envRaw
        .split(",")
        .map(u => u.trim().replace(/\/+$/, ""))
        .filter(Boolean);

    const socketCorsOriginHandler = (origin, callback) => {
        if (!origin) return callback(null, true);
        const normalized = origin.trim().replace(/\/+$/, "");
        if (allowedOrigins.includes(normalized)) {
            return callback(null, normalized);
        }
        return callback(new Error("CORS policy violation: Origin not allowed"), false);
    };

    const io = new Server(server, {
        transports: ["websocket", "polling"],
        perMessageDeflate: false, // Low-latency WebRTC signaling without zlib compression overhead
        pingInterval: 10000,
        pingTimeout: 5000,
        cors: {
            origin: socketCorsOriginHandler,
            methods: ["GET", "POST"],
            allowedHeaders: ["Content-Type", "Authorization"],
            credentials: true
        }
    });

    // Helper to find the room a socket belongs to (O(1) fast lookup)
    const getSocketRoom = (socketId) => {
        const cached = socketToRoom.get(socketId);
        if (cached && connections[cached] && connections[cached].includes(socketId)) {
            return [cached, true];
        }
        for (const [roomKey, roomValue] of Object.entries(connections)) {
            if (roomValue.includes(socketId)) {
                socketToRoom.set(socketId, roomKey);
                return [roomKey, true];
            }
        }
        return ["", false];
    };

    // Validate JWT in Socket.IO middleware if token provided
    io.use((socket, next) => {
        try {
            const token =
                socket.handshake.auth?.token ||
                socket.handshake.headers?.cookie
                    ?.split("token=")[1]
                    ?.split(";")[0];

            if (token) {
                try {
                    const decoded = jwt.verify(token, JWT_SECRET);
                    socket.user = decoded;
                } catch (err) {
                    console.warn(`Socket [${socket.id}] token verification warning:`, err.message);
                }
            }
        } catch (e) {
            console.error("Socket auth error:", e);
        }
        next();
    });

    // Room code validation helpers (supports group calls and p- private calls)
    // Step 4: Strict ONE format everywhere: xxxx-xxxx-xxxx or p-xxxx-xxxx-xxxx with unambiguous alphabet [2-9a-km-z]
    const ROOM_CODE_REGEX = /^(p-)?[2-9a-km-z]{4}-[2-9a-km-z]{4}-[2-9a-km-z]{4}$/i;

    const normalizeRoomCode = (rawPath) => {
        if (!rawPath || typeof rawPath !== "string") return "";
        return rawPath.replace(/^https?:\/\/[^/]+\/?/i, "").replace(/^\//, "").split("?")[0].trim().toLowerCase();
    };

    const isValidRoomCode = (code) => {
        return Boolean(code && ROOM_CODE_REGEX.test(code));
    };

    io.on("connection", (socket) => {
        // Query room participants for Lobby preview
        socket.on("get-room-info", (rawPath) => {
            const path = normalizeRoomCode(rawPath);
            if (!isValidRoomCode(path)) {
                return socket.emit("room-info", {
                    path,
                    count: 0,
                    participants: [],
                    isLocked: false
                });
            }

            const roomClients = connections[path] || [];
            const participants = roomClients.map(id => ({
                socketId: id,
                name: userNames[id] || "Participant",
                avatar: userAvatars[id] || null
            }));

            socket.emit("room-info", {
                path,
                count: roomClients.length,
                participants,
                isLocked: Boolean(roomLocked[path])
            });
        });

        socket.on("join-call", (rawPath, username, token, avatar, _clientAdmitted = false, initialMediaState = null) => {
            const rawForwarded = socket.handshake.headers["x-forwarded-for"];
            const forwardedIp = typeof rawForwarded === "string" ? rawForwarded.split(",")[0].trim() : "";
            const clientIp = forwardedIp || socket.conn?.remoteAddress || socket.handshake.address || "unknown";
            if (isJoinRateLimited(clientIp)) {
                socket.emit("join-error", { message: "Too many join requests. Please slow down and try again in a minute." });
                return;
            }

            const path = normalizeRoomCode(rawPath);
            if (!isValidRoomCode(path)) {
                socket.emit("join-error", { message: "Invalid room code format. Please check the meeting link." });
                return;
            }

            // Token verification on join-call
            if (token && !socket.user) {
                try {
                    socket.user = jwt.verify(token, JWT_SECRET);
                } catch (e) {
                    console.warn(`Invalid token on join-call for socket ${socket.id}`);
                }
            }

            const cleanedUsername = typeof username === "string"
                ? username.replace(/<\/?[^>]+(>|$)/g, "").trim().slice(0, 50)
                : "";
            const safeUsername = cleanedUsername || socket.user?.username || "User";
            const safeAvatar = (typeof avatar === "string" && /^https:\/\/[^\s$.?#].[^\s]*$/i.test(avatar)) ? avatar : null;

            const isPrivateCall = path.startsWith("p-");
            const effectiveMax = isPrivateCall ? 2 : MAX_ROOM_PARTICIPANTS;

            if (!connections[path]) {
                connections[path] = [];
                roomHosts[path] = socket.id;
                roomLocked[path] = false;
                manualLocks[path] = false;
                waitingRooms[path] = [];
                admittedUsers[path] = new Set();
                roomPermissions[path] = { allowScreenShare: true, allowChat: true };
            }

            // ATOMIC ROOM CAPACITY LIMIT (Strict 2 participants for Private Calls, 4 for Group Meetings)
            if (connections[path].length >= effectiveMax) {
                socket.emit("room-full", {
                    message: isPrivateCall
                        ? "This is a private 1-on-1 call. The room is at full capacity (maximum 2 participants)."
                        : `This meeting room has reached the maximum capacity of ${MAX_ROOM_PARTICIPANTS} participants for peer-to-peer mesh calling.`,
                    max: effectiveMax,
                    isPrivate: isPrivateCall
                });
                return;
            }

            // WAITING ROOM CHECK: Server-verified admission only (never trust client-supplied boolean)
            const isServerAdmitted = Boolean(admittedUsers[path]?.has(socket.id));
            if (roomLocked[path] && socket.id !== roomHosts[path] && !isServerAdmitted) {
                if (!waitingRooms[path]) waitingRooms[path] = [];
                const existingIndex = waitingRooms[path].findIndex(u => u.socketId === socket.id);
                if (existingIndex === -1) {
                    waitingRooms[path].push({
                        socketId: socket.id,
                        username: safeUsername,
                        avatar: safeAvatar,
                        time: new Date()
                    });
                } else {
                    waitingRooms[path][existingIndex].username = safeUsername;
                    waitingRooms[path][existingIndex].avatar = safeAvatar;
                }

                socket.emit("waiting-for-admission", {
                    message: "This room is locked by the host. Please wait to be admitted.",
                    path
                });

                if (roomHosts[path]) {
                    io.to(roomHosts[path]).emit("waiting-users-list", waitingRooms[path]);
                    io.to(roomHosts[path]).emit("user-waiting", {
                        socketId: socket.id,
                        username: safeUsername,
                        avatar: safeAvatar
                    });
                }
                return;
            }
            if (isServerAdmitted) {
                admittedUsers[path].delete(socket.id);
            }

            if (!connections[path].includes(socket.id)) {
                connections[path].push(socket.id);
            }

            // ATOMIC AUTO-LOCK: Lock private room once full at 2 (without setting manualLocks)
            if (isPrivateCall && connections[path].length === 2) {
                roomLocked[path] = true;
            }
            socketToRoom.set(socket.id, path);

            userNames[socket.id] = safeUsername;
            userAvatars[socket.id] = safeAvatar;
            userMediaStates[socket.id] = {
                audioEnabled: initialMediaState?.audioEnabled !== false,
                videoEnabled: initialMediaState?.videoEnabled !== false
            };
            timeOnline[socket.id] = new Date();

            // Set or preserve room host (creator is first in room)
            if (!roomHosts[path] || !connections[path].includes(roomHosts[path])) {
                roomHosts[path] = connections[path][0];
            }

            let roomUserNamesMap = {};
            let roomUserAvatarsMap = {};
            let roomMediaStatesMap = {};
            connections[path].forEach((id) => {
                roomUserNamesMap[id] = userNames[id] || "User";
                roomUserAvatarsMap[id] = userAvatars[id] || null;
                roomMediaStatesMap[id] = userMediaStates[id] || { audioEnabled: true, videoEnabled: true };
            });

            const hostSocketId = roomHosts[path];

            for (let a = 0; a < connections[path].length; a++) {
                io.to(connections[path][a]).emit(
                    "user-joined", 
                    socket.id, 
                    connections[path], 
                    roomUserNamesMap, 
                    roomUserAvatarsMap, 
                    hostSocketId,
                    Boolean(roomLocked[path]),
                    roomPermissions[path] || { allowScreenShare: true, allowChat: true },
                    Boolean(isPrivateCall),
                    roomMediaStatesMap
                );
            }

            // Send host the current waiting room list
            if (socket.id === hostSocketId && waitingRooms[path] && waitingRooms[path].length > 0) {
                io.to(socket.id).emit("waiting-users-list", waitingRooms[path]);
            }

            // Sync current active screen presenter to the joining user
            if (activePresenters[path]) {
                socket.emit("screen-presenter-changed", {
                    presenterId: activePresenters[path],
                    presenterName: userNames[activePresenters[path]] || "Presenter"
                });
            }

            // Sync Gemini AI summary status to the joining user
            if (roomAiSummaryEnabled[path]) {
                socket.emit("ai-summary-status-changed", {
                    enabled: true,
                    toggledBy: userNames[roomHosts[path]] || "Host"
                });
            }

            if (messages[path] !== undefined) {
                for (let a = 0; a < messages[path].length; ++a) {
                    io.to(socket.id).emit(
                        "chat-message",
                        messages[path][a]["data"],
                        messages[path][a]["sender"],
                        messages[path][a]["socket-id-sender"]
                    );
                }
            }
        });

        const teardownRoom = (roomCode, waitingCloseMessage = null) => {
            if (waitingCloseMessage && Array.isArray(waitingRooms[roomCode])) {
                waitingRooms[roomCode].forEach((u) => {
                    io.to(u.socketId).emit("admission-denied", { message: waitingCloseMessage });
                });
            }
            delete connections[roomCode];
            delete messages[roomCode];
            delete roomHosts[roomCode];
            delete roomLocked[roomCode];
            delete manualLocks[roomCode];
            delete waitingRooms[roomCode];
            delete admittedUsers[roomCode];
            delete roomPermissions[roomCode];
            delete activePresenters[roomCode];
            delete roomAiSummaryEnabled[roomCode];
        };

        socket.on("signal", (toId, message) => {
            const [matchingRoom, found] = getSocketRoom(socket.id);
            // Security check: Only forward WebRTC signals between participants in the exact same room
            if (found && connections[matchingRoom] && connections[matchingRoom].includes(toId)) {
                io.to(toId).emit("signal", socket.id, message);
            }
        });

        socket.on("chat-message", (data, sender) => {
            if (typeof data !== "string" || !data.trim()) return;
            if (isChatRateLimited(socket.id)) {
                socket.emit("chat-error", "You are sending messages too quickly. Please wait a moment.");
                return;
            }

            let safeData;
            // Strict image MIME check and 2MB raw (<= 2.8MB base64) limit
            if (data.startsWith("data:image/")) {
                const imageMimeRegex = /^data:image\/(png|jpeg|jpg|webp|gif);base64,[A-Za-z0-9+/=]+$/;
                if (data.length > 2.8 * 1024 * 1024 || !imageMimeRegex.test(data)) {
                    socket.emit("chat-error", "Image must be PNG, JPEG, WEBP, or GIF and under 2MB.");
                    return;
                }
                safeData = data;
            } else {
                safeData = data.replace(/<\/?[^>]+(>|$)/g, "").trim().slice(0, 2000);
            }
            if (!safeData) return;

            const safeSender = typeof sender === "string" 
                ? sender.replace(/<\/?[^>]+(>|$)/g, "").trim().slice(0, 50) 
                : (userNames[socket.id] || "User");

            const [matchingRoom, found] = getSocketRoom(socket.id);

            if (found === true) {
                if (roomPermissions[matchingRoom]?.allowChat === false && roomHosts[matchingRoom] !== socket.id) {
                    socket.emit("chat-error", "In-call chat has been disabled by the meeting host.");
                    return;
                }

                if (messages[matchingRoom] === undefined) {
                    messages[matchingRoom] = [];
                }

                messages[matchingRoom].push({
                    sender: safeSender,
                    data: safeData,
                    "socket-id-sender": socket.id
                });
                if (messages[matchingRoom].length > 200) {
                    messages[matchingRoom].shift();
                }

                connections[matchingRoom].forEach((elem) => {
                    io.to(elem).emit("chat-message", safeData, safeSender, socket.id);
                });
            }
        });

        // MEDIA MUTE / CAMERA OFF STATE SYNC ACROSS ROOM
        socket.on("toggle-media-state", (state) => {
            if (!state || typeof state !== "object") return;
            const [matchingRoom, found] = getSocketRoom(socket.id);
            if (!found || !connections[matchingRoom]) return;

            const prev = userMediaStates[socket.id] || { audioEnabled: true, videoEnabled: true };
            const nextState = {
                audioEnabled: state.audioEnabled !== undefined ? Boolean(state.audioEnabled) : prev.audioEnabled,
                videoEnabled: state.videoEnabled !== undefined ? Boolean(state.videoEnabled) : prev.videoEnabled
            };
            userMediaStates[socket.id] = nextState;

            connections[matchingRoom].forEach((elem) => {
                if (elem !== socket.id) {
                    io.to(elem).emit("participant-media-changed", {
                        socketId: socket.id,
                        audioEnabled: nextState.audioEnabled,
                        videoEnabled: nextState.videoEnabled
                    });
                }
            });
        });

        // CHAT TYPING INDICATORS
        socket.on("typing", () => {
            const [matchingRoom, found] = getSocketRoom(socket.id);
            if (found) {
                connections[matchingRoom].forEach((elem) => {
                    if (elem !== socket.id) {
                        io.to(elem).emit("user-typing", {
                            socketId: socket.id,
                            username: userNames[socket.id] || "Someone"
                        });
                    }
                });
            }
        });

        socket.on("stop-typing", () => {
            const [matchingRoom, found] = getSocketRoom(socket.id);
            if (found) {
                connections[matchingRoom].forEach((elem) => {
                    if (elem !== socket.id) {
                        io.to(elem).emit("user-stop-typing", {
                            socketId: socket.id
                        });
                    }
                });
            }
        });

        // LIVE CLOSED CAPTIONS RELAY (Google Meet Style Real-Time Subtitles)
        socket.on("live-caption", (transcript, speaker) => {
            if (typeof transcript !== "string" || !transcript.trim()) return;
            const safeTranscript = transcript.slice(0, 300);
            const safeSpeaker = typeof speaker === "string" ? speaker.slice(0, 50) : (userNames[socket.id] || "Participant");
            const [matchingRoom, found] = getSocketRoom(socket.id);
            if (found) {
                connections[matchingRoom].forEach((elem) => {
                    if (elem !== socket.id) {
                        io.to(elem).emit("remote-caption", { text: safeTranscript, speaker: safeSpeaker, socketId: socket.id });
                    }
                });
            }
        });

        socket.on("reaction", (emoji, sender) => {
            if (typeof emoji !== "string" || emoji.length > 8) return;

            const safeSender = typeof sender === "string" 
                ? sender.trim().slice(0, 50).replace(/[<>]/g, "") 
                : (userNames[socket.id] || "User");

            const [matchingRoom, found] = getSocketRoom(socket.id);

            if (found === true) {
                connections[matchingRoom].forEach((elem) => {
                    io.to(elem).emit("reaction", emoji, safeSender, socket.id);
                });
            }
        });

        socket.on("raise-hand", (isRaised, sender) => {
            const safeSender = typeof sender === "string" 
                ? sender.trim().slice(0, 50).replace(/[<>]/g, "") 
                : (userNames[socket.id] || "User");

            const [matchingRoom, found] = getSocketRoom(socket.id);

            if (found === true) {
                const hostSocketId = roomHosts[matchingRoom] || connections[matchingRoom][0];
                connections[matchingRoom].forEach((elem) => {
                    io.to(elem).emit("raise-hand", Boolean(isRaised), safeSender, socket.id, hostSocketId);
                });
            }
        });

        // Meeting Recording Broadcast
        socket.on("recording-started", (hostName) => {
            const [matchingRoom, found] = getSocketRoom(socket.id);

            if (found === true) {
                const recorder = hostName || userNames[socket.id] || "Host";
                connections[matchingRoom].forEach((elem) => {
                    io.to(elem).emit("recording-status", {
                        isRecording: true,
                        host: recorder
                    });
                });
            }
        });

        socket.on("recording-stopped", () => {
            const [matchingRoom, found] = getSocketRoom(socket.id);

            if (found === true) {
                connections[matchingRoom].forEach((elem) => {
                    io.to(elem).emit("recording-status", {
                        isRecording: false
                    });
                });
            }
        });

        // =========================================================================
        // HOST CONTROL EVENTS (Validated on Server: Only Host Can Emit)
        // =========================================================================

        // Host Control: Lock / Unlock Room
        socket.on("lock-room", (isLocked) => {
            const [matchingRoom, found] = getSocketRoom(socket.id);
            if (!found) return;

            if (roomHosts[matchingRoom] !== socket.id) {
                return socket.emit("host-action-error", "Only the host can lock or unlock this room.");
            }

            const lockedBool = Boolean(isLocked);
            roomLocked[matchingRoom] = lockedBool;
            manualLocks[matchingRoom] = lockedBool;
            connections[matchingRoom].forEach((elem) => {
                io.to(elem).emit("room-lock-changed", { isLocked: roomLocked[matchingRoom] });
            });
        });

        // Host Control: Admit User from Waiting Room
        socket.on("admit-user", (targetSocketId) => {
            const [matchingRoom, found] = getSocketRoom(socket.id);
            if (!found) return;

            if (roomHosts[matchingRoom] !== socket.id) {
                return socket.emit("host-action-error", "Only the host can admit participants.");
            }

            if (!admittedUsers[matchingRoom]) {
                admittedUsers[matchingRoom] = new Set();
            }
            admittedUsers[matchingRoom].add(targetSocketId);

            if (waitingRooms[matchingRoom]) {
                waitingRooms[matchingRoom] = waitingRooms[matchingRoom].filter(u => u.socketId !== targetSocketId);
                io.to(socket.id).emit("waiting-users-list", waitingRooms[matchingRoom]);
            }
            io.to(targetSocketId).emit("admission-granted");
        });

        // Host Control: Deny User from Waiting Room
        socket.on("deny-user", (targetSocketId) => {
            const [matchingRoom, found] = getSocketRoom(socket.id);
            if (!found) return;

            if (roomHosts[matchingRoom] !== socket.id) {
                return socket.emit("host-action-error", "Only the host can deny participants.");
            }

            if (waitingRooms[matchingRoom]) {
                waitingRooms[matchingRoom] = waitingRooms[matchingRoom].filter(u => u.socketId !== targetSocketId);
                io.to(socket.id).emit("waiting-users-list", waitingRooms[matchingRoom]);
            }
            io.to(targetSocketId).emit("admission-denied", {
                message: "The host has declined your request to join this meeting."
            });
        });

        // Query waiting users list
        socket.on("get-waiting-users", () => {
            const [matchingRoom, found] = getSocketRoom(socket.id);
            if (found && roomHosts[matchingRoom] === socket.id) {
                socket.emit("waiting-users-list", waitingRooms[matchingRoom] || []);
            }
        });

        // Host Control: Mute a Specific Participant
        socket.on("mute-participant", (targetSocketId) => {
            const [matchingRoom, found] = getSocketRoom(socket.id);
            if (!found) return;

            if (roomHosts[matchingRoom] !== socket.id) {
                return socket.emit("host-action-error", "Only the host can mute participants.");
            }

            io.to(targetSocketId).emit("force-mute", { mutedBy: userNames[socket.id] || "Host" });
            connections[matchingRoom].forEach((elem) => {
                io.to(elem).emit("participant-muted", {
                    targetSocketId,
                    targetName: userNames[targetSocketId] || "Participant",
                    mutedBy: userNames[socket.id] || "Host"
                });
            });
        });

        // Host Control: Mute All Participants
        socket.on("mute-all", () => {
            const [matchingRoom, found] = getSocketRoom(socket.id);
            if (!found) return;

            if (roomHosts[matchingRoom] !== socket.id) {
                return socket.emit("host-action-error", "Only the host can mute all participants.");
            }

            connections[matchingRoom].forEach((elem) => {
                if (elem !== socket.id) {
                    io.to(elem).emit("force-mute", { mutedBy: userNames[socket.id] || "Host" });
                }
                io.to(elem).emit("all-muted", { mutedBy: userNames[socket.id] || "Host" });
            });
        });

        // Host Control: Remove / Kick a Participant
        socket.on("remove-participant", (targetSocketId) => {
            const [matchingRoom, found] = getSocketRoom(socket.id);
            if (!found) return;

            if (roomHosts[matchingRoom] !== socket.id) {
                return socket.emit("host-action-error", "Only the host can remove participants.");
            }

            io.to(targetSocketId).emit("user-removed", {
                message: "You have been removed from this meeting by the host."
            });

            const index = connections[matchingRoom].indexOf(targetSocketId);
            if (index !== -1) {
                connections[matchingRoom].splice(index, 1);
            }
            socketToRoom.delete(targetSocketId);
            delete userNames[targetSocketId];
            delete userAvatars[targetSocketId];
            delete timeOnline[targetSocketId];
            delete userMediaStates[targetSocketId];
            admittedUsers[matchingRoom]?.delete(targetSocketId);

            if (matchingRoom.startsWith("p-") && connections[matchingRoom].length < 2 && !manualLocks[matchingRoom]) {
                roomLocked[matchingRoom] = false;
            }

            if (activePresenters[matchingRoom] === targetSocketId) {
                delete activePresenters[matchingRoom];
                connections[matchingRoom].forEach((elem) => {
                    io.to(elem).emit("screen-presenter-changed", { presenterId: null, presenterName: null });
                });
            }

            connections[matchingRoom].forEach((elem) => {
                io.to(elem).emit("user-left", targetSocketId);
            });
        });

        // Host Control: Spotlight Participant for Everyone
        socket.on("spotlight-participant", (targetSocketId) => {
            const [matchingRoom, found] = getSocketRoom(socket.id);
            if (!found) return;

            if (roomHosts[matchingRoom] !== socket.id) {
                return socket.emit("host-action-error", "Only the host can spotlight participants for everyone.");
            }

            connections[matchingRoom].forEach((elem) => {
                io.to(elem).emit("spotlight-changed", {
                    spotlightId: targetSocketId,
                    spotlightName: targetSocketId ? (userNames[targetSocketId] || "Participant") : null
                });
            });
        });

        // End Meeting for Everyone (In private calls, either participant can end for both; in group calls, host only)
        const handleTerminateRoom = (socket, customMessage) => {
            const [matchingRoom, found] = getSocketRoom(socket.id);
            if (!found) return;

            const isPrivateCall = matchingRoom.startsWith("p-");
            if (!isPrivateCall && roomHosts[matchingRoom] !== socket.id) {
                return socket.emit("host-action-error", "Only the host can end the meeting for everyone.");
            }

            const senderName = userNames[socket.id] || (isPrivateCall ? "The other participant" : "Host");
            const clients = [...(connections[matchingRoom] || [])];

            clients.forEach((elem) => {
                io.to(elem).emit("meeting-ended-by-host", {
                    hostName: senderName,
                    message: customMessage || (isPrivateCall ? `${senderName} ended the call.` : "The host has ended this meeting for all participants.")
                });
                socketToRoom.delete(elem);
                delete userNames[elem];
                delete userAvatars[elem];
                delete timeOnline[elem];
                delete userMediaStates[elem];
            });

            teardownRoom(matchingRoom, "The host has ended this meeting.");
        };

        socket.on("end-meeting-for-all", () => handleTerminateRoom(socket));
        socket.on("end-call-for-both", () => handleTerminateRoom(socket, `${userNames[socket.id] || "The other participant"} ended the private call.`));

        // Step 9: Host Control - Toggle AI Summary (Host must enable it, off by default)
        socket.on("toggle-ai-summary", (enable) => {
            const [matchingRoom, found] = getSocketRoom(socket.id);
            if (!found) return;

            if (roomHosts[matchingRoom] !== socket.id) {
                return socket.emit("host-action-error", "Only the meeting host can enable or disable AI summaries.");
            }

            roomAiSummaryEnabled[matchingRoom] = Boolean(enable);
            connections[matchingRoom].forEach((elem) => {
                io.to(elem).emit("ai-summary-status-changed", {
                    enabled: roomAiSummaryEnabled[matchingRoom],
                    toggledBy: userNames[socket.id] || "Host"
                });
            });
        });

        // Host Control: Toggle Screen Share Permission for Participants
        socket.on("toggle-screen-share-permission", (allow) => {
            const [matchingRoom, found] = getSocketRoom(socket.id);
            if (!found) return;

            if (roomHosts[matchingRoom] !== socket.id) {
                return socket.emit("host-action-error", "Only the host can manage meeting permissions.");
            }

            if (!roomPermissions[matchingRoom]) roomPermissions[matchingRoom] = { allowScreenShare: true, allowChat: true };
            roomPermissions[matchingRoom].allowScreenShare = Boolean(allow);

            connections[matchingRoom].forEach((elem) => {
                io.to(elem).emit("permissions-changed", roomPermissions[matchingRoom]);
            });
        });

        // Host Control: Toggle Chat Permission for Participants
        socket.on("toggle-chat-permission", (allow) => {
            const [matchingRoom, found] = getSocketRoom(socket.id);
            if (!found) return;

            if (roomHosts[matchingRoom] !== socket.id) {
                return socket.emit("host-action-error", "Only the host can manage meeting permissions.");
            }

            if (!roomPermissions[matchingRoom]) roomPermissions[matchingRoom] = { allowScreenShare: true, allowChat: true };
            roomPermissions[matchingRoom].allowChat = Boolean(allow);

            connections[matchingRoom].forEach((elem) => {
                io.to(elem).emit("permissions-changed", roomPermissions[matchingRoom]);
            });
        });

        // Host Control: Force Turn Off Video for a Participant
        socket.on("force-stop-video", (targetSocketId) => {
            const [matchingRoom, found] = getSocketRoom(socket.id);
            if (!found) return;

            if (roomHosts[matchingRoom] !== socket.id) {
                return socket.emit("host-action-error", "Only the host can turn off participant cameras.");
            }

            io.to(targetSocketId).emit("force-video-off", {
                requestedBy: userNames[socket.id] || "Host"
            });
        });

        // Screen Share: Atomic Single-Presenter Coordination & Bitrate Cap
        socket.on("start-screen-share", () => {
            const [matchingRoom, found] = getSocketRoom(socket.id);
            if (!found || !matchingRoom) return;

            // Reject if someone else is actively presenting
            if (activePresenters[matchingRoom] && activePresenters[matchingRoom] !== socket.id) {
                const presenterName = userNames[activePresenters[matchingRoom]] || "Another participant";
                return socket.emit("screen-share-rejected", {
                    message: `${presenterName} is already sharing their screen. Only one presenter is allowed at a time.`
                });
            }

            // Check if screen sharing was disabled by the room host
            if (roomPermissions[matchingRoom]?.allowScreenShare === false && roomHosts[matchingRoom] !== socket.id) {
                return socket.emit("screen-share-rejected", {
                    message: "Screen sharing has been disabled by the meeting host."
                });
            }

            activePresenters[matchingRoom] = socket.id;
            socket.emit("screen-share-approved");
            (connections[matchingRoom] || []).forEach((elem) => {
                io.to(elem).emit("screen-presenter-changed", {
                    presenterId: socket.id,
                    presenterName: userNames[socket.id] || "Presenter"
                });
            });
        });

        socket.on("stop-screen-share", () => {
            const [matchingRoom, found] = getSocketRoom(socket.id);
            if (found && matchingRoom && activePresenters[matchingRoom] === socket.id) {
                delete activePresenters[matchingRoom];
                (connections[matchingRoom] || []).forEach((elem) => {
                    io.to(elem).emit("screen-presenter-changed", {
                        presenterId: null,
                        presenterName: null
                    });
                });
            }
        });

        socket.on("disconnect", () => {
            chatTimestamps.delete(socket.id);
            const [key, found] = getSocketRoom(socket.id);

            if (found && connections[key]) {
                const index = connections[key].indexOf(socket.id);
                if (index !== -1) {
                    connections[key].splice(index, 1);
                }

                // If private 1-on-1 room drops below 2 and wasn't manually locked, unlock so partner can reconnect
                if (key.startsWith("p-") && connections[key].length < 2 && !manualLocks[key]) {
                    roomLocked[key] = false;
                }

                // If this user was presenting, release the screen lock immediately
                if (activePresenters[key] === socket.id) {
                    delete activePresenters[key];
                    connections[key].forEach((elem) => {
                        io.to(elem).emit("screen-presenter-changed", { presenterId: null, presenterName: null });
                    });
                }

                // Notify remaining participants
                connections[key].forEach((elem) => {
                    io.to(elem).emit("user-left", socket.id);
                });

                delete userNames[socket.id];
                delete userAvatars[socket.id];
                delete timeOnline[socket.id];
                delete userMediaStates[socket.id];
                socketToRoom.delete(socket.id);
                admittedUsers[key]?.delete(socket.id);

                // HOST REASSIGNMENT: If host leaves, designate next oldest participant & sync waiting room queue
                if (roomHosts[key] === socket.id) {
                    if (connections[key].length > 0) {
                        roomHosts[key] = connections[key][0];
                        const newHostName = userNames[roomHosts[key]] || "Host";
                        connections[key].forEach((elem) => {
                            io.to(elem).emit("host-changed", { hostSocketId: roomHosts[key], hostName: newHostName });
                        });
                        if (waitingRooms[key]?.length > 0) {
                            io.to(roomHosts[key]).emit("waiting-users-list", waitingRooms[key]);
                        }
                    } else {
                        teardownRoom(key, "The host has left and closed the waiting room.");
                    }
                }

                // ROOM TEARDOWN: Prevent in-memory chat/room memory leaks
                if (connections[key] && connections[key].length === 0) {
                    teardownRoom(key, "The host has left and closed the waiting room.");
                }
            }

            // Remove from waiting rooms if disconnected and notify host of updated list
            for (const r in waitingRooms) {
                if (waitingRooms[r]) {
                    const prevLen = waitingRooms[r].length;
                    waitingRooms[r] = waitingRooms[r].filter(u => u.socketId !== socket.id);
                    if (waitingRooms[r].length !== prevLen && roomHosts[r]) {
                        io.to(roomHosts[r]).emit("waiting-users-list", waitingRooms[r]);
                    }
                }
            }
        });
    });

    return io;
};