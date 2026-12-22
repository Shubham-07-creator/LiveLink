import { useState, useRef, useCallback, useEffect, useMemo } from 'react';
import { calculateAdaptiveParams } from '../utils/adaptiveQuality';

const DEFAULT_STUN_SERVERS = [
    { urls: "stun:stun.l.google.com:19302" },
    { urls: "stun:stun1.l.google.com:19302" },
    { urls: "stun:stun2.l.google.com:19302" }
];

export default function usePeers({ sendSignal, localStream, myId, onPeerStream, onPeerLeft } = {}) {
    const peersRef = useRef({});
    const peerMetaRef = useRef({});
    const [remoteVideos, setRemoteVideos] = useState([]);
    const [isReconnecting, setIsReconnecting] = useState(false);
    const [reconnectFailed, setReconnectFailed] = useState(false);
    const reconnectTimerRef = useRef(null);
    const iceServersRef = useRef(DEFAULT_STUN_SERVERS);

    const myIdRef = useRef(myId);
    myIdRef.current = myId;
    const localStreamRef = useRef(localStream);
    localStreamRef.current = localStream;
    const sendSignalRef = useRef(sendSignal);
    sendSignalRef.current = sendSignal;
    const onPeerStreamRef = useRef(onPeerStream);
    onPeerStreamRef.current = onPeerStream;

    const setIceServers = useCallback((servers) => {
        if (Array.isArray(servers) && servers.length) iceServersRef.current = servers;
    }, []);

    // 45s Reconnection Watchdog
    useEffect(() => {
        if (isReconnecting) {
            if (!reconnectTimerRef.current) {
                reconnectTimerRef.current = setTimeout(() => setReconnectFailed(true), 45000);
            }
        } else {
            if (reconnectTimerRef.current) {
                clearTimeout(reconnectTimerRef.current);
                reconnectTimerRef.current = null;
            }
            setReconnectFailed(false);
        }
        return () => { if (reconnectTimerRef.current) clearTimeout(reconnectTimerRef.current); };
    }, [isReconnecting]);

    const updateReconnectionState = useCallback(() => {
        const peers = Object.values(peersRef.current);
        const hasReconnecting = peers.some(p => 
            p.pc && (p.pc.connectionState === 'disconnected' || p.pc.iceConnectionState === 'disconnected' || p.pc.connectionState === 'failed')
        );
        setIsReconnecting(hasReconnecting);
    }, []);

    const closePeer = useCallback((peerId) => {
        const peer = peersRef.current[peerId];
        if (peer) {
            if (peer.disconnectTimer) clearTimeout(peer.disconnectTimer);
            if (peer.remoteStream) {
                peer.remoteStream.getTracks().forEach(t => {
                    t.onmute = null;
                    t.onunmute = null;
                    t.onended = null;
                });
            }
            if (peer.pc) {
                try {
                    peer.pc.getReceivers?.().forEach(r => {
                        if (r.track) {
                            r.track.onmute = null;
                            r.track.onunmute = null;
                            r.track.onended = null;
                        }
                    });
                } catch (e) {}
                peer.pc.ontrack = null;
                peer.pc.onicecandidate = null;
                peer.pc.onconnectionstatechange = null;
                peer.pc.oniceconnectionstatechange = null;
                peer.pc.onnegotiationneeded = null;
                try { peer.pc.close(); } catch (e) {}
            }
            delete peersRef.current[peerId];
        }
        delete peerMetaRef.current[peerId];
        setRemoteVideos(prev => prev.filter(v => v.socketId !== peerId));
        onPeerLeft?.(peerId);
        updateReconnectionState();
    }, [onPeerLeft, updateReconnectionState]);

    const updatePeersMeta = useCallback((namesMap = {}, avatarsMap = {}) => {
        Object.keys(namesMap || {}).forEach(id => {
            const nextName = namesMap[id];
            const nextAvatar = avatarsMap?.[id] ?? null;
            peerMetaRef.current[id] = {
                name: nextName || peerMetaRef.current[id]?.name || "Participant",
                avatar: nextAvatar ?? peerMetaRef.current[id]?.avatar ?? null
            };
            if (peersRef.current[id]) {
                if (nextName) peersRef.current[id].name = nextName;
                if (nextAvatar) peersRef.current[id].avatar = nextAvatar;
            }
        });
        setRemoteVideos(prev => prev.map(v => {
            const meta = peerMetaRef.current[v.socketId];
            if (!meta) return v;
            if (v.name === meta.name && v.avatar === meta.avatar) return v;
            return { ...v, name: meta.name, avatar: meta.avatar };
        }));
    }, []);

    // Create RTCPeerConnection with Perfect Negotiation
    const createPeer = useCallback((peerId, meta = {}) => {
        const currentMyId = myIdRef.current;
        // Strict guard: Never create peer connection to oneself or invalid target
        if (!peerId || (currentMyId && peerId === currentMyId)) {
            return null;
        }

        if (peersRef.current[peerId]?.pc) {
            if (meta.name) peersRef.current[peerId].name = meta.name;
            if (meta.avatar) peersRef.current[peerId].avatar = meta.avatar;
            return peersRef.current[peerId].pc;
        }

        const isPolite = currentMyId ? (currentMyId > peerId) : true;
        const pc = new RTCPeerConnection({
            iceServers: iceServersRef.current,
            bundlePolicy: "max-bundle",
            rtcpMuxPolicy: "require",
            iceCandidatePoolSize: 6
        });

        const storedMeta = peerMetaRef.current[peerId] || {};
        const peerEntry = {
            pc,
            isPolite,
            makingOffer: false,
            ignoreOffer: false,
            isSettingRemoteAnswerPending: false,
            iceCandidateQueue: [],
            senders: {},
            disconnectTimer: null,
            name: meta.name || storedMeta.name || "Participant",
            avatar: meta.avatar || storedMeta.avatar || null,
            remoteStream: new MediaStream()
        };
        peersRef.current[peerId] = peerEntry;

        const activeStream = localStreamRef.current;
        if (activeStream) {
            activeStream.getTracks().forEach(track => {
                try {
                    peerEntry.senders[track.kind] = pc.addTrack(track, activeStream);
                } catch (e) {}
            });
        }
        // Ensure audio and video senders exist even if user joined without mic/cam so replaceTrack works without renegotiation
        ['audio', 'video'].forEach((kind) => {
            if (!peerEntry.senders[kind]) {
                try {
                    const transceiver = pc.addTransceiver(kind, { direction: 'sendrecv' });
                    peerEntry.senders[kind] = transceiver.sender;
                } catch (e) {}
            }
        });

        // Codec preferences: prefer H.264 first on mobile, VP8 first on desktop; VP9/AV1 last
        try {
            if (typeof RTCRtpSender.getCapabilities === "function") {
                const capabilities = RTCRtpSender.getCapabilities("video");
                if (capabilities && Array.isArray(capabilities.codecs)) {
                    const isMobileClient = typeof navigator !== "undefined" && (
                        /Android|webOS|iPhone|iPad|iPod|BlackBerry|IEMobile|Opera Mini/i.test(navigator.userAgent) ||
                        (typeof window !== "undefined" && window.innerWidth < 768)
                    );

                    const codecs = [...capabilities.codecs];
                    const h264Codecs = codecs.filter(c => c.mimeType.toLowerCase() === "video/h264");
                    const vp8Codecs = codecs.filter(c => c.mimeType.toLowerCase() === "video/vp8");
                    const vp9Codecs = codecs.filter(c => c.mimeType.toLowerCase() === "video/vp9");
                    const av1Codecs = codecs.filter(c => c.mimeType.toLowerCase() === "video/av1");
                    const otherCodecs = codecs.filter(c => {
                        const m = c.mimeType.toLowerCase();
                        return m !== "video/h264" && m !== "video/vp8" && m !== "video/vp9" && m !== "video/av1";
                    });

                    const sortedCodecs = isMobileClient
                        ? [...h264Codecs, ...vp8Codecs, ...otherCodecs, ...vp9Codecs, ...av1Codecs]
                        : [...vp8Codecs, ...h264Codecs, ...otherCodecs, ...vp9Codecs, ...av1Codecs];

                    pc.getTransceivers().forEach(transceiver => {
                        const kind = transceiver.sender?.track?.kind || transceiver.receiver?.track?.kind;
                        if (kind === "video" && typeof transceiver.setCodecPreferences === "function") {
                            try { transceiver.setCodecPreferences(sortedCodecs); } catch (e) {}
                        }
                    });
                }
            }
        } catch (e) {}

        // Audio Priority: protect audio transmission
        if (peerEntry.senders['audio'] && typeof peerEntry.senders['audio'].getParameters === 'function') {
            try {
                const audioParams = peerEntry.senders['audio'].getParameters();
                if (!audioParams.encodings || audioParams.encodings.length === 0) audioParams.encodings = [{}];
                audioParams.encodings[0].networkPriority = 'high';
                peerEntry.senders['audio'].setParameters(audioParams).catch(() => {});
            } catch (e) {}
        }

        // Camera sender initial settings
        if (peerEntry.senders['video'] && typeof peerEntry.senders['video'].getParameters === 'function') {
            try {
                const params = peerEntry.senders['video'].getParameters();
                params.degradationPreference = 'maintain-framerate';
                if (!params.encodings || params.encodings.length === 0) params.encodings = [{}];
                params.encodings[0].networkPriority = 'high';
                peerEntry.senders['video'].setParameters(params).catch(() => {});
            } catch (e) {}
        }

        pc.onnegotiationneeded = async () => {
            if (pc.signalingState !== "stable" || peerEntry.makingOffer) return;
            try {
                peerEntry.makingOffer = true;
                await pc.setLocalDescription();
                sendSignalRef.current?.(peerId, { description: pc.localDescription });
            } catch (err) {
                console.error(`[WebRTC] Negotiation error for ${peerId}:`, err);
            } finally {
                peerEntry.makingOffer = false;
            }
        };

        pc.onicecandidate = (event) => {
            if (event.candidate) {
                sendSignalRef.current?.(peerId, { candidate: event.candidate });
            }
        };

        pc.ontrack = (event) => {
            if (!peerEntry.remoteStream) {
                peerEntry.remoteStream = new MediaStream();
            }
            peerEntry.remoteStream.getTracks().forEach((existing) => {
                if (existing.kind === event.track.kind && existing.readyState === 'ended' && existing.id !== event.track.id) {
                    peerEntry.remoteStream.removeTrack(existing);
                }
            });
            if (!peerEntry.remoteStream.getTracks().some(t => t.id === event.track.id)) {
                peerEntry.remoteStream.addTrack(event.track);
            }
            if (event.streams && event.streams[0]) {
                event.streams[0].getTracks().forEach((t) => {
                    if (!peerEntry.remoteStream.getTracks().some(existing => existing.id === t.id)) {
                        peerEntry.remoteStream.addTrack(t);
                    }
                });
            }

            const streamToUse = peerEntry.remoteStream;

            const syncRemoteVideo = () => {
                // Guard against late async track.onended/onmute events firing after closePeer removed this peer
                if (peersRef.current[peerId] !== peerEntry) return;
                const videoTracks = streamToUse.getVideoTracks();
                const hasVideo = videoTracks.length > 0 && videoTracks.some(t => t.readyState === 'live' && t.enabled !== false);
                const sig = streamToUse.getTracks().map(t => `${t.id}:${t.kind}:${t.readyState}:${t.muted}`).join('|');

                setRemoteVideos(prev => {
                    const existingIndex = prev.findIndex(v => v.socketId === peerId);
                    const existing = existingIndex !== -1 ? prev[existingIndex] : null;
                    if (
                        existing &&
                        existing.stream === streamToUse &&
                        existing.videoEnabled === hasVideo &&
                        existing.name === peerEntry.name &&
                        existing.avatar === peerEntry.avatar &&
                        existing.trackSignature === sig
                    ) {
                        return prev;
                    }
                    const item = {
                        socketId: peerId,
                        stream: streamToUse,
                        name: peerEntry.name,
                        avatar: peerEntry.avatar,
                        videoEnabled: hasVideo,
                        trackSignature: sig
                    };
                    if (existingIndex !== -1) {
                        const copy = [...prev];
                        copy[existingIndex] = item;
                        return copy;
                    }
                    return [...prev, item];
                });
            };

            event.track.onunmute = syncRemoteVideo;
            event.track.onmute = syncRemoteVideo;
            event.track.onended = syncRemoteVideo;

            syncRemoteVideo();
            onPeerStreamRef.current?.(peerId, streamToUse);
        };

        const handleStateChange = () => {
            const state = pc.connectionState || pc.iceConnectionState;
            if (state === 'disconnected') {
                setIsReconnecting(true);
                if (!peerEntry.disconnectTimer) {
                    peerEntry.disconnectTimer = setTimeout(() => {
                        if (peersRef.current[peerId] === peerEntry && (pc.connectionState === 'disconnected' || pc.iceConnectionState === 'disconnected')) {
                            try { pc.restartIce(); } catch (e) {}
                        }
                    }, 5000);
                }
            } else if (state === 'failed') {
                setIsReconnecting(true);
                if (!peerEntry.iceRestartedOnce) {
                    peerEntry.iceRestartedOnce = true;
                    try { pc.restartIce(); } catch (e) {}
                } else {
                    setTimeout(() => {
                        if (peersRef.current[peerId] === peerEntry && (pc.connectionState === 'failed' || pc.iceConnectionState === 'failed')) {
                            closePeer(peerId);
                            createPeer(peerId, meta);
                        }
                    }, 2000);
                }
            } else if (state === 'connected') {
                peerEntry.iceRestartedOnce = false;
                if (peerEntry.disconnectTimer) {
                    clearTimeout(peerEntry.disconnectTimer);
                    peerEntry.disconnectTimer = null;
                }
                updateReconnectionState();
            }
        };

        pc.onconnectionstatechange = handleStateChange;
        pc.oniceconnectionstatechange = handleStateChange;
        return pc;
    }, [closePeer, updateReconnectionState]);

    // Signal handling
    const handleSignal = useCallback(async (senderId, signalData) => {
        const currentMyId = myIdRef.current;
        if (!senderId || (currentMyId && senderId === currentMyId)) return;

        let peer = peersRef.current[senderId];
        if (!peer) {
            createPeer(senderId, {});
            peer = peersRef.current[senderId];
        }
        if (!peer?.pc) return;
        const pc = peer.pc;

        try {
            if (signalData.description) {
                const { description } = signalData;
                const readyForOffer = !peer.makingOffer && (pc.signalingState === "stable" || peer.isSettingRemoteAnswerPending);
                const offerCollision = description.type === "offer" && !readyForOffer;
                peer.ignoreOffer = !peer.isPolite && offerCollision;
                if (peer.ignoreOffer) return;

                peer.isSettingRemoteAnswerPending = description.type === "answer";
                await pc.setRemoteDescription(new RTCSessionDescription(description));
                peer.isSettingRemoteAnswerPending = false;

                while (peer.iceCandidateQueue.length > 0) {
                    const cand = peer.iceCandidateQueue.shift();
                    try { await pc.addIceCandidate(new RTCIceCandidate(cand)); } catch (e) {}
                }

                if (description.type === "offer") {
                    await pc.setLocalDescription();
                    sendSignalRef.current?.(senderId, { description: pc.localDescription });
                }
            } else if (signalData.candidate) {
                const cand = new RTCIceCandidate(signalData.candidate);
                if (pc.remoteDescription?.type) {
                    try { await pc.addIceCandidate(cand); } catch (e) {}
                } else {
                    peer.iceCandidateQueue.push(signalData.candidate);
                }
            }
        } catch (err) {
            console.error(`[WebRTC] Signal handling error from ${senderId}:`, err);
        }
    }, [createPeer]);

    // Live track replacement (Instant seamless track swap without renegotiation)
    const replaceTrackOnPeers = useCallback(async (kind, newTrack, options = {}) => {
        const promises = Object.values(peersRef.current).map(async (peer) => {
            let sender = peer.senders?.[kind];
            if (!sender && peer.pc) {
                const matchedTransceiver = peer.pc.getTransceivers?.().find(
                    t => t.sender?.track?.kind === kind || t.receiver?.track?.kind === kind
                );
                const existing = matchedTransceiver?.sender || peer.pc.getSenders?.().find(s => s.track?.kind === kind);
                if (existing) {
                    if (!peer.senders) peer.senders = {};
                    peer.senders[kind] = existing;
                    sender = existing;
                }
            }
            if (sender && typeof sender.replaceTrack === 'function') {
                try {
                    await sender.replaceTrack(newTrack || null);

                    if (kind === 'audio' && newTrack && typeof sender.getParameters === 'function') {
                        try {
                            const audioParams = sender.getParameters();
                            if (audioParams) {
                                if (!audioParams.encodings || audioParams.encodings.length === 0) audioParams.encodings = [{}];
                                audioParams.encodings[0].networkPriority = 'high';
                                await sender.setParameters(audioParams);
                            }
                        } catch (aErr) {}
                    }

                    // Step 3: Screen share degradationPreference 'maintain-resolution' vs camera 'maintain-framerate'
                    if (kind === 'video' && typeof sender.getParameters === 'function') {
                        try {
                            const params = sender.getParameters();
                            if (params) {
                                try {
                                    params.degradationPreference = options.isScreenSharing ? 'maintain-resolution' : 'maintain-framerate';
                                } catch (degErr) {
                                    // Feature detect: silently ignore if unsupported
                                }
                                if (!params.encodings || params.encodings.length === 0) params.encodings = [{}];
                                if (options.isScreenSharing) {
                                    params.encodings[0].maxBitrate = 1200000; // Cap screen bitrate to 1.2Mbps
                                    params.encodings[0].maxFramerate = 15;    // Cap screen framerate to 10-15fps
                                    params.encodings[0].scaleResolutionDownBy = 1.0;
                                } else {
                                    // Restore standard camera encoding headroom when exiting screen share
                                    delete params.encodings[0].maxFramerate;
                                    params.encodings[0].maxBitrate = 1500000;
                                }
                                await sender.setParameters(params);
                            }
                        } catch (pErr) {}
                    }
                } catch (e) {
                    console.warn(`[usePeers] replaceTrack failed for ${kind}:`, e?.message);
                }
            }
        });
        await Promise.all(promises);
    }, []);

    // PHASE 2: Adaptive sender parameter adjustment
    const applyAdaptiveQuality = useCallback(async (options) => {
        const { targetBitrate, targetFps, targetScale } = calculateAdaptiveParams(options);
        for (const peer of Object.values(peersRef.current)) {
            const videoSender = peer.senders?.['video'];
            if (videoSender && typeof videoSender.getParameters === 'function') {
                try {
                    const params = videoSender.getParameters();
                    try {
                        params.degradationPreference = options.isScreenSharing ? 'maintain-resolution' : 'maintain-framerate';
                    } catch (degErr) {
                        // Feature-detect: ignore if unsupported
                    }
                    if (!params.encodings || params.encodings.length === 0) params.encodings = [{}];
                    params.encodings[0].maxBitrate = targetBitrate;
                    params.encodings[0].maxFramerate = targetFps;
                    params.encodings[0].scaleResolutionDownBy = targetScale;
                    params.encodings[0].networkPriority = 'high';
                    await videoSender.setParameters(params);
                } catch (e) {}
            }
        }
    }, []);

    // Pause video sends when tab is hidden (Audio stays active)
    useEffect(() => {
        const handleVisibilityChange = () => {
            const isHidden = document.hidden;
            Object.values(peersRef.current).forEach(peer => {
                const videoSender = peer.senders?.['video'];
                if (videoSender && typeof videoSender.getParameters === 'function') {
                    try {
                        const params = videoSender.getParameters();
                        if (params.encodings?.[0]) {
                            params.encodings[0].active = !isHidden;
                            videoSender.setParameters(params).catch(() => {});
                        }
                    } catch (e) {}
                }
            });
        };
        document.addEventListener('visibilitychange', handleVisibilityChange);
        return () => document.removeEventListener('visibilitychange', handleVisibilityChange);
    }, []);

    const closeAllPeers = useCallback(() => {
        Object.keys(peersRef.current).forEach(id => closePeer(id));
        peersRef.current = {};
        setRemoteVideos([]);
        setIsReconnecting(false);
    }, [closePeer]);

    // Sync tracks if localStream arrives or updates after peers were already created
    useEffect(() => {
        if (!localStream) return;
        const tracks = localStream.getTracks();
        Object.values(peersRef.current).forEach((peer) => {
            if (!peer.pc) return;
            tracks.forEach((track) => {
                let sender = peer.senders?.[track.kind];
                if (!sender) {
                    const matched = peer.pc.getTransceivers?.().find(
                        t => t.sender?.track?.kind === track.kind || t.receiver?.track?.kind === track.kind
                    );
                    if (matched?.sender) {
                        sender = matched.sender;
                        peer.senders[track.kind] = sender;
                    }
                }
                if (sender && typeof sender.replaceTrack === 'function') {
                    if (sender.track !== track) {
                        sender.replaceTrack(track).catch(() => {});
                    }
                } else {
                    try {
                        peer.senders[track.kind] = peer.pc.addTrack(track, localStream);
                    } catch (e) {}
                }
            });
        });
    }, [localStream]);

    useEffect(() => {
        const handleBeforeUnload = () => closeAllPeers();
        window.addEventListener('beforeunload', handleBeforeUnload);
        return () => {
            window.removeEventListener('beforeunload', handleBeforeUnload);
            closeAllPeers();
        };
    }, [closeAllPeers]);

    return useMemo(() => ({
        peersRef, remoteVideos, isReconnecting, reconnectFailed, setRemoteVideos,
        setIceServers, createPeer, closePeer, closeAllPeers, handleSignal,
        replaceTrackOnPeers, applyAdaptiveQuality, updatePeersMeta
    }), [
        remoteVideos, isReconnecting, reconnectFailed,
        setIceServers, createPeer, closePeer, closeAllPeers, handleSignal,
        replaceTrackOnPeers, applyAdaptiveQuality, updatePeersMeta
    ]);
}
