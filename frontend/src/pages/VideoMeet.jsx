import React, { useState, useEffect, useRef, useContext, useCallback, useMemo } from 'react';
import { useParams, useNavigate, useLocation } from 'react-router-dom';
import axios from 'axios';
import io from 'socket.io-client';
import { Box, Typography, useMediaQuery } from '@mui/material';

import server from '../environment';
import tokens from '../tokens';
import { AuthContext, authClient } from '../contexts/AuthContext';
import useMedia from '../hooks/useMedia';
import usePeers from '../hooks/usePeers';
import useSignaling from '../hooks/useSignaling';
import useStats from '../hooks/useStats';
import useHotkeys from '../hooks/useHotkeys';
import useVoiceActivity from '../hooks/useVoiceActivity';

import Lobby from '../components/video/Lobby';
import Stage from '../components/video/Stage';
import TopBar from '../components/video/TopBar';
import KeyboardShortcutsModal from '../components/video/KeyboardShortcutsModal';
import NetworkDiagnosticsModal from '../components/video/NetworkDiagnosticsModal';
import ControlDock from '../components/video/ControlDock';
import ChatDrawer from '../components/video/ChatDrawer';
import PeopleDrawer from '../components/video/PeopleDrawer';
import FloatingReactions from '../components/video/FloatingReactions';
import ReconnectingBanner from '../components/video/ReconnectingBanner';
import DeviceSettingsModal from '../components/video/DeviceSettingsModal';
import WaitingRoomModal from '../components/video/WaitingRoomModal';
import CaptionsOverlay from '../components/video/CaptionsOverlay';
import { Button, Modal, Toast } from '../components/ui';
import { MeetingRecorder } from '../utils/meetingRecorder';
import { isValidRoomCode } from '../utils/roomCode';
import { setSoundChimesEnabled } from '../utils/audioChimes';

export default function VideoMeet() {
    const { url } = useParams();
    const navigate = useNavigate();
    const location = useLocation();
    const { userData } = useContext(AuthContext);
    const isMobile = useMediaQuery('(max-width:600px)');

    // Read persisted user call preferences (DB preferences override localStorage defaults)
    const prefMicMuted = userData?.preferences?.micMuted ?? (localStorage.getItem('livelink_pref_mic_muted') === 'true');
    const prefCamOff = userData?.preferences?.cameraOff ?? (localStorage.getItem('livelink_pref_cam_off') === 'true');
    const prefChimes = userData?.preferences?.chimesEnabled ?? (localStorage.getItem('livelink_pref_chimes') !== 'false');
    const prefLowBw = userData?.preferences?.lowBandwidth ?? (localStorage.getItem('livelink_pref_low_bw') === 'true');

    useEffect(() => {
        setSoundChimesEnabled(prefChimes);
    }, [prefChimes]);

    const [isInMeeting, setIsInMeeting] = useState(false);
    const isLoggedIn = Boolean(localStorage.getItem("token"));
    const storedName = localStorage.getItem("user_name");

    const [displayName, setDisplayName] = useState(() => {
        if (userData?.name) return userData.name;
        if (userData?.username) return userData.username;
        if (isLoggedIn && storedName) return storedName;
        return '';
    });

    // Auto-sync logged in user name when userData arrives
    useEffect(() => {
        if (userData) {
            const resolved = userData.name || userData.username || '';
            if (resolved) {
                setDisplayName(resolved);
            }
        }
    }, [userData]);

    // Step 4: Strict room code validation on join
    useEffect(() => {
        if (url && !isValidRoomCode(url)) {
            navigate('/', {
                replace: true,
                state: { toast: "Invalid room code format. Room codes must follow xxxx-xxxx-xxxx or p-xxxx-xxxx-xxxx." }
            });
        }
    }, [url, navigate]);

    const [viewMode, setViewMode] = useState('grid');
    const [pinnedUser, setPinnedUser] = useState(null);
    const [chatOpen, setChatOpen] = useState(false);
    const [peopleOpen, setPeopleOpen] = useState(false);
    const [settingsOpen, setSettingsOpen] = useState(false);
    const [leaveConfirmOpen, setLeaveConfirmOpen] = useState(false);
    const [shortcutsOpen, setShortcutsOpen] = useState(false);
    const [diagnosticsOpen, setDiagnosticsOpen] = useState(false);
    const [controlsVisible, setControlsVisible] = useState(true);
    const [callDuration, setCallDuration] = useState(0);

    const [lobbyParticipants, setLobbyParticipants] = useState([]);
    const [roomFullInfo, setRoomFullInfo] = useState(null);
    const [duplicateTab, setDuplicateTab] = useState(false);
    const [audioPlaybackBlocked, setAudioPlaybackBlocked] = useState(false);
    const [toast, setToast] = useState({ open: false, message: '', severity: 'info' });

    const recorderRef = useRef(new MeetingRecorder());
    const [isRecording, setIsRecording] = useState(false);
    const [captionsActive, setCaptionsActive] = useState(false);
    const captionsActiveRef = useRef(false);
    const [captionText, setCaptionText] = useState('');
    const [aiSummaryModalOpen, setAiSummaryModalOpen] = useState(false);
    const [aiSummaryText, setAiSummaryText] = useState('');
    const [isGeneratingAiSummary, setIsGeneratingAiSummary] = useState(false);
    const transcriptHistoryRef = useRef([]);
    const recognitionRef = useRef(null);
    const callStartTimeRef = useRef(null);
    const autoScreenTriggeredRef = useRef(false);
    const peersRef = useRef(null);
    const signalingRef = useRef(null);

    const media = useMedia({
        isInMeeting,
        initialMuted: prefMicMuted,
        initialCamOff: prefCamOff,
        onTrackReplaced: (kind, track, options) => peersRef.current?.replaceTrackOnPeers(kind, track, options),
        onScreenShareEnded: () => signalingRef.current?.stopScreenShareSignal?.()
    });

    const mediaStateSyncRef = useRef({ audioEnabled: media.audioEnabled, videoEnabled: media.videoEnabled });
    useEffect(() => {
        mediaStateSyncRef.current = { audioEnabled: media.audioEnabled, videoEnabled: media.videoEnabled };
        if (isInMeeting && signalingRef.current?.socketIdRef?.current) {
            signalingRef.current?.sendMediaState?.(mediaStateSyncRef.current);
        }
    }, [isInMeeting, media.audioEnabled, media.videoEnabled]);

    useEffect(() => {
        if (isInMeeting && media.mediaError) {
            setToast({ open: true, message: media.mediaError, severity: 'warning' });
        }
    }, [isInMeeting, media.mediaError]);

    const handleToggleAudio = useCallback(() => {
        const nextAudio = media.toggleAudio();
        mediaStateSyncRef.current = { ...mediaStateSyncRef.current, audioEnabled: nextAudio };
        signalingRef.current?.sendMediaState?.(mediaStateSyncRef.current);
        return nextAudio;
    }, [media]);

    const handleToggleVideo = useCallback(() => {
        const nextVideo = media.toggleVideo();
        mediaStateSyncRef.current = { ...mediaStateSyncRef.current, videoEnabled: nextVideo };
        signalingRef.current?.sendMediaState?.(mediaStateSyncRef.current);
        return nextVideo;
    }, [media]);

    const signaling = useSignaling({
        roomUrl: url,
        userData,
        isChatOpen: chatOpen,
        onSignalReceived: (senderId, data) => peersRef.current?.handleSignal(senderId, data),
        onUserJoined: (joinedId, clients, namesMap, avatarsMap, roomHost, myId) => {
            const currentMyId = myId || signaling.socketIdRef?.current || signaling.socketId;
            peersRef.current?.updatePeersMeta?.(namesMap, avatarsMap);

            // Strict mesh rule: Never connect to oneself
            clients.forEach(cId => {
                if (!cId || cId === currentMyId) return;

                // Asymmetric offer initiation:
                // Existing participants in the room initiate connection to newly joined participants.
                if (joinedId !== currentMyId && cId === joinedId) {
                    peersRef.current?.createPeer(cId, { name: namesMap?.[cId], avatar: avatarsMap?.[cId] });
                }
            });

            // Reliable Fallback for newly joined user: If after 2.5s no offer has arrived from an existing participant,
            // initiate as fallback to ensure 100% connection reliability.
            if (joinedId === currentMyId) {
                clients.forEach(cId => {
                    if (!cId || cId === currentMyId) return;
                    setTimeout(() => {
                        if (peersRef.current && !peersRef.current.peersRef.current[cId]) {
                            peersRef.current.createPeer(cId, { name: namesMap?.[cId], avatar: avatarsMap?.[cId] });
                        }
                    }, 2500);
                });
            }
        },
        onUserLeft: (leftId) => peersRef.current?.closePeer(leftId),
        onForceMute: () => {
            if (media.audioEnabled) {
                media.muteAudio?.();
            }
            mediaStateSyncRef.current = { ...mediaStateSyncRef.current, audioEnabled: false };
            signalingRef.current?.sendMediaState?.(mediaStateSyncRef.current);
            setToast({ open: true, message: "You were muted by the meeting host.", severity: 'warning' });
        },
        onForceVideoOff: ({ requestedBy }) => {
            if (media.videoEnabled) handleToggleVideo();
            setToast({ open: true, message: `Your camera was turned off by ${requestedBy || "the host"}.`, severity: 'warning' });
        },
        onMeetingEndedByHost: ({ hostName, message }) => {
            peersRef.current?.closeAllPeers();
            media.stopAllMedia();
            navigate('/', { state: { toast: message || `This meeting was ended for all participants by ${hostName || "the host"}.` } });
        },
        onUserRemoved: (msg) => {
            peersRef.current?.closeAllPeers();
            media.stopAllMedia();
            navigate('/', { state: { toast: msg } });
        },
        onRoomFull: (info) => setRoomFullInfo(info)
    });

    const peers = usePeers({
        sendSignal: signaling.sendSignal,
        localStream: media.localStream,
        myId: signaling.socketIdRef?.current || signaling.socketId
    });
    peersRef.current = peers;
    signalingRef.current = signaling;
    const stats = useStats({ peersRef: peers.peersRef, isCallActive: isInMeeting });

    // Handle screen share toggling with atomic single presenter check
    const handleToggleScreenShare = useCallback(async () => {
        if (media.isScreenSharing) {
            media.stopScreenShare();
            signaling.stopScreenShareSignal?.();
            return;
        }

        // Host permission check
        if (!signaling.isHost && signaling.roomPermissions?.allowScreenShare === false) {
            setToast({ open: true, message: "Screen sharing has been locked by the meeting host.", severity: 'warning' });
            return;
        }

        // Single presenter check: Only one presenter at a time
        if (signaling.activePresenter && signaling.activePresenter.presenterId && signaling.activePresenter.presenterId !== (signaling.socketIdRef?.current || signaling.socketId)) {
            setToast({
                open: true,
                message: `${signaling.activePresenter.presenterName || 'Another participant'} is already sharing their screen. Only one presenter is allowed at a time.`,
                severity: 'warning'
            });
            return;
        }

        // Request approval from signaling server
        try {
            await signaling.requestStartScreenShare();
            const stream = await media.startScreenShare();
            if (!stream) {
                // User cancelled browser dialog
                signaling.stopScreenShareSignal?.();
            }
        } catch (err) {
            setToast({
                open: true,
                message: err?.message || "Someone is already sharing their screen.",
                severity: 'warning'
            });
        }
    }, [media, signaling]);

    // Client-side real-time voice activity detection (VAD) for active speaker pulse
    const { localSpeaking, speakingPeers } = useVoiceActivity(media.localStream, !media.audioEnabled, peers.remoteVideos);
    const combinedSpeakingPeers = useMemo(
        () => ({ ...stats.activeSpeakingPeers, ...speakingPeers }),
        [stats.activeSpeakingPeers, speakingPeers]
    );

    const handleToggleHand = useCallback(() => signaling.toggleRaiseHand(displayName), [signaling, displayName]);
    const handleToggleChat = useCallback(() => {
        setChatOpen(prev => {
            if (!prev) signaling.setNewMessagesCount(0);
            return !prev;
        });
    }, [signaling]);
    const handleTogglePeople = useCallback(() => setPeopleOpen(prev => !prev), []);
    const handleToggleHelp = useCallback(() => setShortcutsOpen(prev => !prev), []);
    const handleCloseModals = useCallback(() => {
        setChatOpen(false);
        setPeopleOpen(false);
        setSettingsOpen(false);
        setLeaveConfirmOpen(false);
        setShortcutsOpen(false);
        setDiagnosticsOpen(false);
    }, []);

    useHotkeys({
        onToggleAudio: handleToggleAudio,
        onToggleVideo: handleToggleVideo,
        onToggleScreenShare: handleToggleScreenShare,
        onToggleHand: handleToggleHand,
        onToggleChat: handleToggleChat,
        onTogglePeople: handleTogglePeople,
        onToggleHelp: handleToggleHelp,
        onCloseModals: handleCloseModals,
        enabled: isInMeeting
    });

    useEffect(() => { if (media.isScreenSharing) setViewMode('speaker'); }, [media.isScreenSharing]);

    // Auto-trigger screen share if launched from Dashboard "Share screen" card (?screen=true)
    useEffect(() => {
        if (!isInMeeting || autoScreenTriggeredRef.current || !signaling.socketId) return;
        const params = new URLSearchParams(location.search);
        if (params.get('screen') === 'true') {
            autoScreenTriggeredRef.current = true;
            handleToggleScreenShare();
        }
    }, [isInMeeting, signaling.socketId, location.search, handleToggleScreenShare]);

    useEffect(() => {
        if (!isInMeeting) return;
        const effectiveQuality = (prefLowBw && stats.overallQuality === 'Good') ? 'Weak' : stats.overallQuality;
        peers.applyAdaptiveQuality({
            participantCount: peers.remoteVideos.length + 1,
            isLocalSpeaker: localSpeaking && media.audioEnabled,
            isScreenSharing: media.isScreenSharing,
            isMobile,
            qualityTier: effectiveQuality
        });
    }, [isInMeeting, peers.remoteVideos.length, localSpeaking, media.audioEnabled, media.isScreenSharing, isMobile, stats.overallQuality, prefLowBw, peers]);

    useEffect(() => {
        // Step 8: Ping health endpoint immediately to wake Render free-tier container
        fetch(`${server}/health`).catch(() => {});

        try {
            const cachedIce = sessionStorage.getItem("livelink_ice_servers");
            if (cachedIce) {
                const parsed = JSON.parse(cachedIce);
                if (Array.isArray(parsed) && parsed.length) peers.setIceServers(parsed);
            }
        } catch (e) {}

        axios.get(`${server}/api/v1/users/ice_servers`, { withCredentials: true })
            .then(res => {
                if (res.data?.iceServers?.length) {
                    peers.setIceServers(res.data.iceServers);
                    try { sessionStorage.setItem("livelink_ice_servers", JSON.stringify(res.data.iceServers)); } catch (e) {}
                }
            })
            .catch(() => {});
        media.initMedia();
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, []);

    // Step 9: Accumulate remote captions into transcript history for AI summary
    useEffect(() => {
        if (signaling.remoteCaption?.text) {
            transcriptHistoryRef.current.push(`${signaling.remoteCaption.speaker || 'Participant'}: ${signaling.remoteCaption.text}`);
        }
    }, [signaling.remoteCaption]);

    // Call duration timer
    useEffect(() => {
        if (!isInMeeting) return;
        const interval = setInterval(() => {
            if (callStartTimeRef.current) {
                setCallDuration(Math.floor((Date.now() - callStartTimeRef.current) / 1000));
            }
        }, 1000);
        return () => clearInterval(interval);
    }, [isInMeeting]);

    useEffect(() => {
        if (isInMeeting) return;
        const isSecure = server.startsWith("https");
        const previewSocket = io.connect(server, {
            secure: isSecure,
            withCredentials: true,
            transports: ['websocket', 'polling']
        });
        previewSocket.emit("get-room-info", url);
        previewSocket.on("room-info", (data) => {
            if (data?.participants) setLobbyParticipants(data.participants);
        });
        return () => { try { previewSocket.disconnect(); } catch (e) {} };
    }, [url, isInMeeting]);

    useEffect(() => {
        if (!window.BroadcastChannel) return;
        const channel = new BroadcastChannel(`livelink_active_${url}`);
        channel.onmessage = (e) => {
            if (e.data === 'ping') channel.postMessage('pong');
            else if (e.data === 'pong') setDuplicateTab(true);
        };
        channel.postMessage('ping');
        return () => channel.close();
    }, [url]);

    const toggleCaptions = useCallback(() => {
        if (captionsActive) {
            captionsActiveRef.current = false;
            try { recognitionRef.current?.stop(); } catch (e) {}
            setCaptionsActive(false);
            setCaptionText('');
            return;
        }
        const SpeechRec = window.SpeechRecognition || window.webkitSpeechRecognition;
        if (!SpeechRec) {
            setToast({ open: true, message: "Captions are only supported in Chromium browsers.", severity: 'warning' });
            return;
        }
        const rec = new SpeechRec();
        rec.continuous = true;
        rec.interimResults = true;
        rec.onresult = (e) => {
            // Send only active utterance window starting from e.resultIndex so captions never freeze past 300 chars
            const startIdx = Math.max(0, e.resultIndex);
            let segment = '';
            for (let i = startIdx; i < e.results.length; i++) {
                segment += e.results[i][0]?.transcript || '';
            }
            const cleanSegment = segment.trim();
            if (cleanSegment) {
                setCaptionText(cleanSegment);
                signaling.sendCaption?.(cleanSegment, displayName);
            }
            const last = e.results[e.results.length - 1];
            if (last?.isFinal && last[0]?.transcript?.trim()) {
                transcriptHistoryRef.current.push(`${displayName || 'You'}: ${last[0].transcript.trim()}`);
            }
        };
        rec.onerror = () => {
            captionsActiveRef.current = false;
            setCaptionsActive(false);
        };
        rec.onend = () => {
            if (captionsActiveRef.current) {
                try { rec.start(); } catch (e) { setCaptionsActive(false); captionsActiveRef.current = false; }
            }
        };
        rec.start();
        recognitionRef.current = rec;
        captionsActiveRef.current = true;
        setCaptionsActive(true);
    }, [captionsActive, displayName, signaling]);

    useEffect(() => {
        return () => {
            captionsActiveRef.current = false;
            try { recognitionRef.current?.stop(); } catch (e) {}
        };
    }, []);

    // Step 9: Generate Gemini Meeting Summary from in-memory transcript
    const handleGenerateAiSummary = async () => {
        const transcript = transcriptHistoryRef.current.join("\n").slice(-15000).trim();
        if (!transcript) {
            setToast({ open: true, message: "No transcript recorded yet. Enable captions during your meeting first.", severity: 'warning' });
            return;
        }
        setIsGeneratingAiSummary(true);
        try {
            const res = await authClient.post('/ai_summary', {
                roomCode: url,
                transcript
            });
            setAiSummaryText(res.data?.summary || "No summary returned.");
            setAiSummaryModalOpen(true);
        } catch (err) {
            const msg = err.response?.data?.message || (err.response?.status === 429 ? "AI rate limit reached. Please try again in a minute." : "Failed to generate AI summary.");
            setToast({ open: true, message: msg, severity: 'warning' });
        } finally {
            setIsGeneratingAiSummary(false);
        }
    };

    const handleAudioAutoplayBlocked = useCallback((blocked) => {
        setAudioPlaybackBlocked(Boolean(blocked));
    }, []);

    const handleResumeBlockedAudio = useCallback(() => {
        document.querySelectorAll('audio[data-remote-audio="true"], video').forEach((el) => {
            el.play?.().catch(() => {});
        });
        setAudioPlaybackBlocked(false);
    }, []);

    const togglePiP = useCallback(async () => {
        if (!document.pictureInPictureEnabled) {
            setToast({ open: true, message: "Picture-in-picture is not supported in this browser.", severity: 'warning' });
            return;
        }
        try {
            if (document.pictureInPictureElement) {
                await document.exitPictureInPicture();
            } else {
                const videoEls = document.querySelectorAll('video');
                const targetVideo = Array.from(videoEls).find(v => v.dataset.remote === 'true' && v.srcObject) || Array.from(videoEls).find(v => !v.muted && v.srcObject) || videoEls[0];
                if (targetVideo) {
                    await targetVideo.requestPictureInPicture();
                } else {
                    setToast({ open: true, message: "No active video stream available for PiP.", severity: 'info' });
                }
            }
        } catch (err) {
            console.warn("PiP toggle error:", err);
        }
    }, []);

    const toggleRecording = useCallback(() => {
        if (isRecording) {
            recorderRef.current.stopRecording();
            setIsRecording(false);
            signaling.notifyRecordingStopped();
            setToast({ open: true, message: "Recording saved to your device.", severity: 'success' });
        } else {
            const started = recorderRef.current.startRecording(media.localStream, peers.remoteVideos, media.screenStream);
            if (started) {
                setIsRecording(true);
                signaling.notifyRecordingStarted(displayName);
                setToast({ open: true, message: "Recording started. Saved on your device.", severity: 'info' });
            } else {
                setToast({ open: true, message: "Recording is not supported or missing active streams in this browser.", severity: 'warning' });
            }
        }
    }, [isRecording, media.localStream, media.screenStream, peers.remoteVideos, displayName, signaling]);

    const handleJoin = () => {
        // Blur lobby focus so global keyboard hotkeys (M, V, C, H, S, P) work immediately on entry
        if (document.activeElement && typeof document.activeElement.blur === 'function') {
            document.activeElement.blur();
        }
        callStartTimeRef.current = Date.now();
        setIsInMeeting(true);
        signaling.connect(displayName, {
            audioEnabled: media.audioEnabled,
            videoEnabled: media.videoEnabled
        });
    };

    const saveCallHistoryNonBlocking = (durationSec, participantCount) => {
        if (!localStorage.getItem('token')) return;
        authClient.post('/add_to_activity', {
            meeting_code: url,
            duration: durationSec,
            participantCount
        }).catch(() => {});
    };

    const confirmLeave = () => {
        setLeaveConfirmOpen(false);
        if (isRecording) toggleRecording();
        captionsActiveRef.current = false;
        try { recognitionRef.current?.stop(); } catch (e) {}

        const durationSec = callStartTimeRef.current ? Math.round((Date.now() - callStartTimeRef.current) / 1000) : 0;
        saveCallHistoryNonBlocking(durationSec, peers.remoteVideos.length + 1);

        signaling.disconnect();
        media.stopAllMedia();
        peers.closeAllPeers();
        navigate('/', { state: { feedbackRoom: url } });
    };

    const currentLocalSocketId = signaling.socketIdRef?.current || signaling.socketId;

    const participantList = [
        { socketId: currentLocalSocketId, name: displayName, isLocal: true, isHost: signaling.isHost, isHandRaised: signaling.isHandRaised, avatar: userData?.avatar },
        ...peers.remoteVideos
            .filter(r => r.socketId !== currentLocalSocketId)
            .map(r => ({ socketId: r.socketId, name: r.name, isLocal: false, isHost: r.socketId === signaling.hostSocketId, isHandRaised: Boolean(signaling.raisedHands[r.socketId]), avatar: r.avatar }))
    ];

    return (
        <Box sx={{ width: '100vw', height: { xs: '100dvh', sm: '100vh' }, bgcolor: '#090d16', color: 'white', position: 'relative', overflow: 'hidden' }}>
            {!isInMeeting ? (
                <Lobby localStream={media.localStream} username={displayName} onUsernameChange={setDisplayName}
                    isLoggedIn={isLoggedIn} userAvatar={userData?.avatar || localStorage.getItem("user_avatar")}
                    videoEnabled={media.videoEnabled} audioEnabled={media.audioEnabled} permissionDenied={media.permissionDenied}
                    mediaError={media.mediaError}
                    audioVolume={media.audioVolume} videoDevices={media.videoDevices} audioInputDevices={media.audioInputDevices}
                    audioOutputDevices={media.audioOutputDevices} selectedCamera={media.selectedCamera}
                    selectedMicrophone={media.selectedMicrophone} selectedSpeaker={media.selectedSpeaker}
                    lobbyParticipants={lobbyParticipants}
                    isServerWaking={signaling.isServerWaking}
                    onRetryServer={() => signaling.retryConnection(displayName)}
                    onToggleVideo={handleToggleVideo} onToggleAudio={handleToggleAudio} onSwitchCamera={media.switchCamera}
                    onSwitchMicrophone={media.switchMicrophone} onSwitchSpeaker={media.switchSpeaker}
                    onRetryMedia={media.initMedia}
                    onJoinWithoutMedia={media.joinWithoutMedia} onJoinMeeting={handleJoin} />
            ) : (
                <>
                    <TopBar roomCode={url} duration={callDuration} participantCount={participantList.length}
                        isRecording={isRecording || signaling.remoteRecording.isRecording} isVisible={controlsVisible}
                        isPrivateCall={signaling.isPrivateCall || url?.startsWith("p-")}
                        onCopyLink={() => { navigator.clipboard.writeText(window.location.href); setToast({ open: true, message: "Meeting link copied", severity: 'success' }); }}
                        onTogglePeople={handleTogglePeople}
                        onToggleHelp={handleToggleHelp}
                        onOpenDiagnostics={() => setDiagnosticsOpen(true)} />

                    {/* Step 9: Participant Consent Banner for Gemini AI Summary */}
                    {signaling.aiSummaryEnabled && (
                        <Box
                            sx={{
                                position: 'absolute',
                                top: { xs: 58, sm: 66 },
                                left: '50%',
                                transform: 'translateX(-50%)',
                                zIndex: 28,
                                bgcolor: 'rgba(15, 23, 42, 0.92)',
                                border: '1px solid rgba(59, 130, 246, 0.5)',
                                borderRadius: tokens.radii.pill,
                                px: 2,
                                py: 0.6,
                                display: 'flex',
                                alignItems: 'center',
                                gap: 1.2,
                                boxShadow: '0 4px 14px rgba(0,0,0,0.4)',
                                backdropFilter: 'blur(8px)'
                            }}
                        >
                            <Box sx={{ width: 8, height: 8, borderRadius: '50%', bgcolor: '#3b82f6' }} />
                            <Typography sx={{ fontSize: '12px', fontWeight: 600, color: '#93c5fd' }}>
                                AI Summary Active: Transcript will be sent to Google Gemini
                            </Typography>
                        </Box>
                    )}

                    {!signaling.socketId && (signaling.isServerWaking || signaling.connectionError) && (
                        <Box
                            role="status"
                            sx={{
                                position: 'absolute',
                                top: { xs: 58, sm: 66 },
                                left: '50%',
                                transform: 'translateX(-50%)',
                                zIndex: 35,
                                bgcolor: 'rgba(127, 29, 29, 0.94)',
                                border: '1px solid rgba(248, 113, 113, 0.55)',
                                borderRadius: tokens.radii.pill,
                                px: 2,
                                py: 0.75,
                                display: 'flex',
                                alignItems: 'center',
                                gap: 1.5,
                                maxWidth: '92vw',
                                boxShadow: '0 6px 18px rgba(0,0,0,0.45)',
                                backdropFilter: 'blur(8px)'
                            }}
                        >
                            <Typography sx={{ fontSize: '12px', fontWeight: 600, color: '#fecaca' }}>
                                {signaling.connectionError
                                    ? 'Unable to reach meeting server (connection or CORS blocked). Other participants cannot join yet.'
                                    : 'Waking meeting server... Connecting you to peers.'}
                            </Typography>
                            <Button
                                variant="secondary"
                                size="small"
                                onClick={() => signaling.retryConnection(displayName)}
                            >
                                Retry
                            </Button>
                        </Box>
                    )}

                    {audioPlaybackBlocked && (
                        <Box
                            role="status"
                            sx={{
                                position: 'absolute',
                                top: { xs: 108, sm: 112 },
                                left: '50%',
                                transform: 'translateX(-50%)',
                                zIndex: 36,
                                bgcolor: 'rgba(15, 23, 42, 0.94)',
                                border: '1px solid rgba(96, 165, 250, 0.55)',
                                borderRadius: tokens.radii.pill,
                                px: 2,
                                py: 0.75,
                                display: 'flex',
                                alignItems: 'center',
                                gap: 1.5,
                                maxWidth: '92vw',
                                boxShadow: '0 6px 18px rgba(0,0,0,0.45)',
                                backdropFilter: 'blur(8px)'
                            }}
                        >
                            <Typography sx={{ fontSize: '12px', fontWeight: 600, color: '#e2e8f0' }}>
                                Call audio is paused by your browser.
                            </Typography>
                            <Button
                                variant="primary"
                                size="small"
                                onClick={handleResumeBlockedAudio}
                            >
                                Enable sound
                            </Button>
                        </Box>
                    )}

                    <Stage localStream={media.localStream} screenStream={media.screenStream} isScreenSharing={media.isScreenSharing}
                        remoteVideos={peers.remoteVideos} remoteMediaStates={signaling.remoteMediaStates}
                        localName={displayName} localAvatar={userData?.avatar}
                        localSocketId={currentLocalSocketId} hostSocketId={signaling.hostSocketId}
                        videoEnabled={media.videoEnabled} audioEnabled={media.audioEnabled}
                        localSpeaking={localSpeaking && media.audioEnabled}
                        activeSpeakingPeers={combinedSpeakingPeers} peerQualities={stats.peerQualities} overallQuality={stats.overallQuality}
                        raisedHands={signaling.raisedHands} isLocalHandRaised={signaling.isHandRaised} viewMode={viewMode}
                        pinnedUser={pinnedUser} spotlightUser={signaling.spotlightUser}
                        activePresenterId={signaling.activePresenter?.presenterId}
                        selectedSpeaker={media.selectedSpeaker}
                        onAudioAutoplayBlocked={handleAudioAutoplayBlocked}
                        onPinUser={setPinnedUser} onSpotlightUser={signaling.spotlightParticipant}
                        isHost={signaling.isHost} />

                    <ControlDock videoEnabled={media.videoEnabled} audioEnabled={media.audioEnabled} isScreenSharing={media.isScreenSharing}
                        isHandRaised={signaling.isHandRaised} isRecording={isRecording} isHost={signaling.isHost} viewMode={viewMode}
                        captionsActive={captionsActive} unreadMessages={signaling.newMessagesCount}
                        waitingCount={signaling.waitingUsers.length}
                        onToggleAudio={handleToggleAudio}
                        onToggleVideo={handleToggleVideo}
                        onToggleScreenShare={handleToggleScreenShare}
                        onToggleHand={handleToggleHand} onSendReaction={(em) => signaling.sendReaction(em, displayName)}
                        onToggleViewMode={() => setViewMode(v => v === 'grid' ? 'speaker' : 'grid')} onToggleCaptions={toggleCaptions}
                        onToggleChat={handleToggleChat}
                        onTogglePeople={handleTogglePeople} onToggleRecording={toggleRecording}
                        onOpenSettings={() => setSettingsOpen(true)} onLeaveCall={() => setLeaveConfirmOpen(true)}
                        onActivity={setControlsVisible}
                        onTogglePiP={togglePiP}
                        onOpenDiagnostics={() => setDiagnosticsOpen(true)} />

                    <FloatingReactions reactions={signaling.reactions} />
                    <ChatDrawer open={chatOpen} onClose={() => setChatOpen(false)} messages={signaling.messages}
                        typingUser={signaling.typingUser} currentUserId={signaling.socketId}
                        isChatDisabled={!signaling.isHost && signaling.roomPermissions?.allowChat === false}
                        onSendMessage={(txt) => signaling.sendMessage(txt, displayName)} onSendTyping={signaling.sendTyping} />

                    <PeopleDrawer open={peopleOpen} onClose={() => setPeopleOpen(false)} participants={participantList}
                        isHost={signaling.isHost} isRoomLocked={signaling.isRoomLocked} roomPermissions={signaling.roomPermissions}
                        waitingUsers={signaling.waitingUsers}
                        aiSummaryEnabled={signaling.aiSummaryEnabled}
                        onToggleAiSummary={signaling.toggleAiSummary}
                        onGenerateAiSummary={handleGenerateAiSummary}
                        isGeneratingAiSummary={isGeneratingAiSummary}
                        onLockRoom={signaling.lockRoom} onMuteAll={signaling.muteAll}
                        onEndMeetingForAll={() => setLeaveConfirmOpen(true)}
                        onToggleScreenSharePermission={signaling.toggleScreenSharePermission}
                        onToggleChatPermission={signaling.toggleChatPermission}
                        onAdmitUser={signaling.admitUser} onDenyUser={signaling.denyUser}
                        onMuteParticipant={signaling.muteParticipant} onForceStopVideo={signaling.forceStopVideo}
                        onRemoveParticipant={signaling.removeParticipant} />

                    <CaptionsOverlay
                        active={captionsActive || Boolean(signaling.remoteCaption?.text)}
                        currentTranscript={captionText || signaling.remoteCaption?.text || ''}
                        speakerName={captionText ? 'You' : (signaling.remoteCaption?.speaker || '')} />
                    <ReconnectingBanner isReconnecting={peers.isReconnecting} reconnectFailed={peers.reconnectFailed} onRetry={() => window.location.reload()} onLeave={() => navigate('/')} />
                    <WaitingRoomModal isWaiting={signaling.isWaitingForAdmission} isDenied={signaling.admissionDenied} onLeave={() => navigate('/')} />
                    <DeviceSettingsModal open={settingsOpen} onClose={() => setSettingsOpen(false)} videoDevices={media.videoDevices}
                        audioInputDevices={media.audioInputDevices} audioOutputDevices={media.audioOutputDevices} selectedCamera={media.selectedCamera}
                        selectedMicrophone={media.selectedMicrophone} selectedSpeaker={media.selectedSpeaker} onSwitchCamera={media.switchCamera}
                        onSwitchMicrophone={media.switchMicrophone} onSwitchSpeaker={media.switchSpeaker} />
                    <KeyboardShortcutsModal open={shortcutsOpen} onClose={() => setShortcutsOpen(false)} />
                    <NetworkDiagnosticsModal open={diagnosticsOpen} onClose={() => setDiagnosticsOpen(false)} statsSummary={stats.statsSummary} overallQuality={stats.overallQuality} />
                </>
            )}

            {/* Leave Meeting Confirmation Dialog */}
            <Modal open={leaveConfirmOpen} onClose={() => setLeaveConfirmOpen(false)}
                title={(signaling.isPrivateCall || url?.startsWith("p-")) ? "Leave or End Call" : (signaling.isHost ? "Host Controls: Leave or End Meeting" : "Leave meeting?")}
                description={(signaling.isPrivateCall || url?.startsWith("p-"))
                    ? "You can leave this call or end the call for both participants."
                    : (signaling.isHost
                        ? "As the host, you can leave the call or permanently end the meeting for all participants."
                        : "Are you sure you want to disconnect from this call?"
                    )
                }
                actions={
                    <>
                        <Button variant="ghost" size="normal" onClick={() => setLeaveConfirmOpen(false)}>Cancel</Button>
                        <Button variant="secondary" size="normal" onClick={confirmLeave}>Leave call</Button>
                        {(signaling.isHost || signaling.isPrivateCall || url?.startsWith("p-")) && (
                            <Button variant="danger" size="normal" onClick={() => {
                                setLeaveConfirmOpen(false);
                                if (isRecording) toggleRecording();
                                captionsActiveRef.current = false;
                                try { recognitionRef.current?.stop(); } catch (e) {}
                                const durationSec = callStartTimeRef.current ? Math.round((Date.now() - callStartTimeRef.current) / 1000) : 0;
                                saveCallHistoryNonBlocking(durationSec, peers.remoteVideos.length + 1);
                                media.stopAllMedia();
                                peers.closeAllPeers();
                                signaling.endMeetingForAll();
                                navigate('/', { state: { toast: (signaling.isPrivateCall || url?.startsWith("p-")) ? "You ended the call for both participants." : "You ended the meeting for all participants." } });
                            }}>
                                {(signaling.isPrivateCall || url?.startsWith("p-")) ? "End call for both" : "End for all"}
                            </Button>
                        )}
                    </>
                } />

            {/* Room Capacity Reached Modal */}
            <Modal open={Boolean(roomFullInfo)} onClose={() => navigate('/')} title="Room capacity reached"
                description={roomFullInfo?.message || "This room has reached the maximum of 4 participants for peer-to-peer calling."}
                actions={<Button variant="primary" size="normal" onClick={() => navigate('/')}>Return to home</Button>} />

            {/* Step 9: Gemini AI Meeting Summary Modal */}
            <Modal
                open={aiSummaryModalOpen}
                onClose={() => setAiSummaryModalOpen(false)}
                title="Google Gemini Meeting Summary"
                description="Executive summary generated via Gemini. The raw transcript was not stored on any server."
                actions={
                    <>
                        <Button variant="ghost" size="normal" onClick={() => {
                            navigator.clipboard.writeText(aiSummaryText);
                            setToast({ open: true, message: "Summary copied to clipboard", severity: 'success' });
                        }}>
                            Copy Summary
                        </Button>
                        <Button variant="primary" size="normal" onClick={() => setAiSummaryModalOpen(false)}>
                            Close
                        </Button>
                    </>
                }
            >
                <Box
                    sx={{
                        maxHeight: '50vh',
                        overflowY: 'auto',
                        p: 2,
                        borderRadius: tokens.radii.tile,
                        bgcolor: 'rgba(0,0,0,0.3)',
                        border: '1px solid rgba(255,255,255,0.08)',
                        color: '#f8fafc',
                        fontSize: '13.5px',
                        lineHeight: 1.6,
                        whiteSpace: 'pre-wrap'
                    }}
                >
                    {aiSummaryText}
                </Box>
            </Modal>

            <Toast
                open={media.showMutedHint}
                message="You are speaking while muted"
                severity="info"
                onClose={() => media.setShowMutedHint(false)}
            />
            <Toast open={toast.open} message={toast.message} severity={toast.severity} onClose={() => setToast(t => ({ ...t, open: false }))} />
            <Toast
                open={duplicateTab}
                message="You have this meeting open in another tab"
                severity="warning"
                onClose={() => setDuplicateTab(false)}
            />
        </Box>
    );
}
