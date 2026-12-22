import { useState, useRef, useEffect, useCallback } from 'react';
import { createSilenceTrack, createBlackVideoTrack } from '../utils/mediaFallback';

const getAudioConstraints = (micId) => ({
    ...(micId ? { deviceId: { exact: micId } } : {}),
    echoCancellation: true,
    noiseSuppression: true,
    autoGainControl: true
});

const getVideoConstraints = (cameraId) => ({
    ...(cameraId ? { deviceId: { exact: cameraId } } : { facingMode: "user" }),
    width: { ideal: 1280, max: 1920 },
    height: { ideal: 720, max: 1080 },
    frameRate: { ideal: 30, max: 30 }
});

const getFriendlyMediaError = (err, deviceLabel = 'Camera') => {
    const name = err?.name || '';
    if (name === 'NotAllowedError' || name === 'PermissionDeniedError') {
        return `${deviceLabel} access is blocked by your browser. Click the site settings icon in the address bar to allow permissions.`;
    }
    if (name === 'NotReadableError' || name === 'TrackStartError') {
        return `${deviceLabel} is currently in use by another app or browser tab. Close it and retry.`;
    }
    if (name === 'NotFoundError' || name === 'DevicesNotFoundError') {
        return `No ${deviceLabel.toLowerCase()} device was found on this system.`;
    }
    if (name === 'OverconstrainedError') {
        return `Selected ${deviceLabel.toLowerCase()} does not support the requested resolution.`;
    }
    return `Could not start ${deviceLabel.toLowerCase()}: ${err?.message || 'Unknown device error'}`;
};

export default function useMedia({ onTrackReplaced, onSpeakingStateChange, onScreenShareEnded, isInMeeting = false, initialMuted = false, initialCamOff = false } = {}) {
    const [localStream, setLocalStream] = useState(null);
    const [screenStream, setScreenStream] = useState(null);
    const [videoEnabled, setVideoEnabled] = useState(!initialCamOff);
    const [audioEnabled, setAudioEnabled] = useState(!initialMuted);
    const [isScreenSharing, setIsScreenSharing] = useState(false);
    const [permissionDenied, setPermissionDenied] = useState(false);
    const [mediaError, setMediaError] = useState('');
    const [videoDevices, setVideoDevices] = useState([]);
    const [audioInputDevices, setAudioInputDevices] = useState([]);
    const [audioOutputDevices, setAudioOutputDevices] = useState([]);
    const [selectedCamera, setSelectedCamera] = useState('');
    const [selectedMicrophone, setSelectedMicrophone] = useState('');
    const [selectedSpeaker, setSelectedSpeaker] = useState('');
    const [audioVolume, setAudioVolume] = useState(0);
    const [showMutedHint, setShowMutedHint] = useState(false);

    const audioContextRef = useRef(null);
    const analyserRef = useRef(null);
    const animFrameRef = useRef(null);
    const localStreamRef = useRef(null);
    const screenStreamRef = useRef(null);
    const mountedRef = useRef(true);
    const initRequestIdRef = useRef(0);
    const acquiringAudioRef = useRef(false);
    const visualizerUnlockCleanupRef = useRef(null);
    const screenAudioMixerRef = useRef(null);
    const isInMeetingRef = useRef(isInMeeting);
    isInMeetingRef.current = isInMeeting;
    const lastVolumeEmitRef = useRef({ vol: 0, time: 0, mutedHint: false, speaking: false });
    const initialPrefsRef = useRef({ initialMuted, initialCamOff });
    initialPrefsRef.current = { initialMuted, initialCamOff };

    const loadDevices = useCallback(async () => {
        try {
            if (!navigator.mediaDevices?.enumerateDevices) return;
            const devices = await navigator.mediaDevices.enumerateDevices();
            setVideoDevices(devices.filter(d => d.kind === 'videoinput'));
            setAudioInputDevices(devices.filter(d => d.kind === 'audioinput'));
            setAudioOutputDevices(devices.filter(d => d.kind === 'audiooutput'));
        } catch (e) {}
    }, []);

    const stopAudioVisualizer = useCallback(() => {
        if (visualizerUnlockCleanupRef.current) {
            visualizerUnlockCleanupRef.current();
            visualizerUnlockCleanupRef.current = null;
        }
        if (animFrameRef.current) cancelAnimationFrame(animFrameRef.current);
        animFrameRef.current = null;
        if (audioContextRef.current) {
            try { audioContextRef.current.close(); } catch (e) {}
            audioContextRef.current = null;
        }
        analyserRef.current = null;
        setAudioVolume(0);
    }, []);

    const startAudioVisualizer = useCallback((stream) => {
        stopAudioVisualizer();
        const AudioCtx = window.AudioContext || window.webkitAudioContext;
        if (!AudioCtx || !stream?.getAudioTracks().length) return;
        try {
            const ctx = new AudioCtx();
            audioContextRef.current = ctx;

            const resumeOnGesture = () => {
                if (ctx.state === 'suspended') {
                    ctx.resume().catch(() => {});
                }
                if (ctx.state === 'running' && visualizerUnlockCleanupRef.current) {
                    visualizerUnlockCleanupRef.current();
                    visualizerUnlockCleanupRef.current = null;
                }
            };

            if (ctx.state === 'suspended') {
                ctx.resume().catch(() => {});
                window.addEventListener('pointerdown', resumeOnGesture);
                window.addEventListener('keydown', resumeOnGesture);
                window.addEventListener('touchstart', resumeOnGesture);
                visualizerUnlockCleanupRef.current = () => {
                    window.removeEventListener('pointerdown', resumeOnGesture);
                    window.removeEventListener('keydown', resumeOnGesture);
                    window.removeEventListener('touchstart', resumeOnGesture);
                };
            }

            const source = ctx.createMediaStreamSource(stream);
            const analyser = ctx.createAnalyser();
            analyser.fftSize = 64;
            source.connect(analyser);
            analyserRef.current = analyser;
            const dataArray = new Uint8Array(analyser.frequencyBinCount);
            const check = (now) => {
                if (!analyserRef.current) return;
                // Throttle sampling to ~10Hz (100ms) instead of 60Hz root re-renders
                if (now - lastVolumeEmitRef.current.time >= 100) {
                    lastVolumeEmitRef.current.time = now;
                    analyserRef.current.getByteFrequencyData(dataArray);
                    let sum = 0;
                    for (let i = 0; i < dataArray.length; i++) sum += dataArray[i];
                    const vol = Math.min(100, Math.round((sum / dataArray.length) * 2.2));
                    const activeTrack = stream.getAudioTracks()[0];
                    const isMuted = !activeTrack?.enabled;
                    const isFallback = Boolean(activeTrack?.__isFallback);
                    const speaking = !isFallback && !isMuted && vol > 15;
                    const mutedHint = !isFallback && isMuted && vol > 25;

                    // Update volume bar state only in Lobby when volume meaningfully changed
                    if (!isInMeetingRef.current && Math.abs(vol - lastVolumeEmitRef.current.vol) >= 5) {
                        lastVolumeEmitRef.current.vol = vol;
                        setAudioVolume(vol);
                    }
                    if (speaking !== lastVolumeEmitRef.current.speaking) {
                        lastVolumeEmitRef.current.speaking = speaking;
                        onSpeakingStateChange?.(speaking);
                    }
                    if (mutedHint !== lastVolumeEmitRef.current.mutedHint) {
                        lastVolumeEmitRef.current.mutedHint = mutedHint;
                        setShowMutedHint(mutedHint);
                    }
                }
                animFrameRef.current = requestAnimationFrame(check);
            };
            animFrameRef.current = requestAnimationFrame(check);
        } catch (e) {}
    }, [stopAudioVisualizer, onSpeakingStateChange]);

    const applyStreamPrefsAndSync = useCallback((stream) => {
        const { initialMuted: muteAudio, initialCamOff: disableCam } = initialPrefsRef.current;
        const vTracks = stream.getVideoTracks();
        const aTracks = stream.getAudioTracks();
        if (disableCam) vTracks.forEach(t => { t.enabled = false; });
        if (muteAudio) aTracks.forEach(t => { t.enabled = false; });
        setVideoEnabled(vTracks.length > 0 && vTracks.some(t => t.enabled));
        setAudioEnabled(aTracks.length > 0 && aTracks.some(t => t.enabled));
    }, []);

    const initMedia = useCallback(async () => {
        const requestId = ++initRequestIdRef.current;
        if (localStreamRef.current) {
            localStreamRef.current.getTracks().forEach((t) => { try { t.stop(); } catch (e) {} });
        }
        try {
            const stream = await navigator.mediaDevices.getUserMedia({
                video: getVideoConstraints(selectedCamera),
                audio: getAudioConstraints(selectedMicrophone)
            });
            if (!mountedRef.current || requestId !== initRequestIdRef.current) {
                stream.getTracks().forEach(t => t.stop());
                return;
            }
            localStreamRef.current = stream;
            applyStreamPrefsAndSync(stream);
            setLocalStream(stream);
            setPermissionDenied(false);
            setMediaError('');
            startAudioVisualizer(stream);
            await loadDevices();
        } catch (err) {
            if (!mountedRef.current || requestId !== initRequestIdRef.current) return;

            let fallbackStream = null;
            let videoInitErr = err;
            let audioInitErr = null;

            try {
                let vid;
                try {
                    vid = await navigator.mediaDevices.getUserMedia({ video: getVideoConstraints(selectedCamera) });
                } catch (vConstraintErr) {
                    if (vConstraintErr.name === 'NotAllowedError' || vConstraintErr.name === 'PermissionDeniedError') {
                        throw vConstraintErr;
                    }
                    vid = await navigator.mediaDevices.getUserMedia({ video: true });
                }
                if (!mountedRef.current || requestId !== initRequestIdRef.current) {
                    vid.getTracks().forEach(t => t.stop());
                    return;
                }
                fallbackStream = vid;
                videoInitErr = null;
            } catch (vErr) {
                videoInitErr = vErr;
            }

            try {
                let aud;
                try {
                    aud = await navigator.mediaDevices.getUserMedia({ audio: getAudioConstraints(selectedMicrophone) });
                } catch (aConstraintErr) {
                    if (aConstraintErr.name === 'NotAllowedError' || aConstraintErr.name === 'PermissionDeniedError') {
                        throw aConstraintErr;
                    }
                    try {
                        aud = await navigator.mediaDevices.getUserMedia({
                            audio: selectedMicrophone ? { deviceId: { exact: selectedMicrophone } } : true
                        });
                    } catch (aDevErr) {
                        if (aDevErr.name === 'NotAllowedError' || aDevErr.name === 'PermissionDeniedError' || !selectedMicrophone) {
                            throw aDevErr;
                        }
                        aud = await navigator.mediaDevices.getUserMedia({ audio: true });
                    }
                }
                if (!mountedRef.current || requestId !== initRequestIdRef.current) {
                    aud.getTracks().forEach(t => t.stop());
                    fallbackStream?.getTracks().forEach(t => t.stop());
                    return;
                }
                audioInitErr = null;
                if (fallbackStream) {
                    aud.getAudioTracks().forEach(t => fallbackStream.addTrack(t));
                } else {
                    fallbackStream = aud;
                }
            } catch (aErr) {
                audioInitErr = aErr;
            }

            const isVideoDenied = videoInitErr && (videoInitErr.name === 'NotAllowedError' || videoInitErr.name === 'PermissionDeniedError');
            const isAudioDenied = audioInitErr && (audioInitErr.name === 'NotAllowedError' || audioInitErr.name === 'PermissionDeniedError');

            if (fallbackStream && fallbackStream.getTracks().length > 0) {
                localStreamRef.current = fallbackStream;
                applyStreamPrefsAndSync(fallbackStream);
                setLocalStream(fallbackStream);
                setPermissionDenied(false);
                if (videoInitErr) {
                    setMediaError(getFriendlyMediaError(videoInitErr, 'Camera'));
                } else if (audioInitErr) {
                    setMediaError(getFriendlyMediaError(audioInitErr, 'Microphone'));
                } else {
                    setMediaError('');
                }
                if (fallbackStream.getAudioTracks().length) {
                    startAudioVisualizer(fallbackStream);
                }
            } else {
                const allDenied =
                    (err.name === 'NotAllowedError' || err.name === 'PermissionDeniedError') &&
                    (!videoInitErr || isVideoDenied) &&
                    (!audioInitErr || isAudioDenied);
                setPermissionDenied(Boolean(allDenied));
                setVideoEnabled(false);
                setAudioEnabled(false);
                setMediaError(
                    allDenied
                        ? getFriendlyMediaError(err, 'Camera or microphone')
                        : getFriendlyMediaError(videoInitErr || audioInitErr || err, videoInitErr ? 'Camera' : 'Microphone')
                );
            }
            await loadDevices();
        }
    }, [selectedCamera, selectedMicrophone, loadDevices, startAudioVisualizer, applyStreamPrefsAndSync]);

    const joinWithoutMedia = useCallback(() => {
        if (localStreamRef.current) {
            localStreamRef.current.getTracks().forEach(t => { try { t.stop(); } catch (e) {} });
        }
        const tracks = [createBlackVideoTrack(), createSilenceTrack()].filter(Boolean);
        const synthStream = new MediaStream(tracks);
        localStreamRef.current = synthStream;
        setLocalStream(synthStream);
        setVideoEnabled(false);
        setAudioEnabled(false);
        setPermissionDenied(false);
    }, []);

    const acquireVideoTrack = useCallback(async (cameraId = selectedCamera) => {
        if (!navigator.mediaDevices?.getUserMedia) {
            setMediaError('Camera access requires HTTPS or localhost.');
            return false;
        }
        try {
            let stream;
            try {
                stream = await navigator.mediaDevices.getUserMedia({ video: getVideoConstraints(cameraId) });
            } catch (constraintErr) {
                if (constraintErr.name === 'NotAllowedError' || constraintErr.name === 'PermissionDeniedError') {
                    throw constraintErr;
                }
                stream = await navigator.mediaDevices.getUserMedia({ video: true });
            }
            const newTrack = stream.getVideoTracks()[0];
            if (!newTrack) return false;
            if (!mountedRef.current) { stream.getTracks().forEach(t => t.stop()); return false; }

            if (!localStreamRef.current) {
                localStreamRef.current = new MediaStream([newTrack]);
            } else {
                const oldTrack = localStreamRef.current.getVideoTracks()[0];
                if (oldTrack) {
                    localStreamRef.current.removeTrack(oldTrack);
                    try { oldTrack.stop(); } catch (e) {}
                }
                localStreamRef.current.addTrack(newTrack);
            }
            newTrack.enabled = true;
            setLocalStream(new MediaStream(localStreamRef.current.getTracks()));
            setVideoEnabled(true);
            setPermissionDenied(false);
            setMediaError('');
            onTrackReplaced?.('video', newTrack);
            loadDevices();
            return true;
        } catch (err) {
            if (err.name === 'NotAllowedError' || err.name === 'PermissionDeniedError') {
                setPermissionDenied(true);
            }
            setMediaError(getFriendlyMediaError(err, 'Camera'));
            setVideoEnabled(false);
            return false;
        }
    }, [selectedCamera, onTrackReplaced, loadDevices]);

    const switchCamera = useCallback(async (deviceId) => {
        setSelectedCamera(deviceId);
        if (!localStreamRef.current) {
            await acquireVideoTrack(deviceId);
            return;
        }
        try {
            const stream = await navigator.mediaDevices.getUserMedia({ video: getVideoConstraints(deviceId) });
            const newTrack = stream.getVideoTracks()[0];
            const oldTrack = localStreamRef.current.getVideoTracks()[0];
            const shouldEnable = oldTrack?.__isFallback ? true : videoEnabled;
            if (oldTrack) { localStreamRef.current.removeTrack(oldTrack); oldTrack.stop(); }
            localStreamRef.current.addTrack(newTrack);
            newTrack.enabled = shouldEnable;
            setVideoEnabled(shouldEnable);
            setLocalStream(new MediaStream(localStreamRef.current.getTracks()));
            setMediaError('');
            onTrackReplaced?.('video', newTrack);
        } catch (err) {
            setMediaError(getFriendlyMediaError(err, 'Camera'));
        }
    }, [videoEnabled, onTrackReplaced, acquireVideoTrack]);

    const cleanupScreenAudioMixer = useCallback(() => {
        if (!screenAudioMixerRef.current) return;
        try { screenAudioMixerRef.current.mixedTrack?.stop(); } catch (e) {}
        try { screenAudioMixerRef.current.ctx?.close(); } catch (e) {}
        screenAudioMixerRef.current = null;
    }, []);

    const startScreenAudioMix = useCallback((screenMediaStream, micTrackOverride = null) => {
        cleanupScreenAudioMixer();
        const screenAudioTrack = screenMediaStream?.getAudioTracks?.()[0];
        if (!screenAudioTrack || screenAudioTrack.readyState !== 'live') return null;
        const AudioCtx = window.AudioContext || window.webkitAudioContext;
        if (!AudioCtx) {
            onTrackReplaced?.('audio', screenAudioTrack);
            return screenAudioTrack;
        }
        try {
            const ctx = new AudioCtx();
            if (ctx.state === 'suspended') ctx.resume().catch(() => {});
            const dest = ctx.createMediaStreamDestination();

            const screenSrc = ctx.createMediaStreamSource(new MediaStream([screenAudioTrack]));
            screenSrc.connect(dest);

            const micTrack = micTrackOverride || localStreamRef.current?.getAudioTracks?.()[0];
            if (micTrack && micTrack.readyState === 'live' && !micTrack.__isFallback) {
                const micSrc = ctx.createMediaStreamSource(new MediaStream([micTrack]));
                micSrc.connect(dest);
            }

            const mixedTrack = dest.stream.getAudioTracks()[0];
            if (mixedTrack) {
                screenAudioMixerRef.current = { ctx, mixedTrack };
                onTrackReplaced?.('audio', mixedTrack);
                return mixedTrack;
            }
            try { ctx.close(); } catch (e) {}
        } catch (e) {
            onTrackReplaced?.('audio', screenAudioTrack);
            return screenAudioTrack;
        }
        return null;
    }, [cleanupScreenAudioMixer, onTrackReplaced]);

    const acquireAudioTrack = useCallback(async (micId = selectedMicrophone) => {
        if (acquiringAudioRef.current) return false;
        if (!navigator.mediaDevices?.getUserMedia) {
            setMediaError('Microphone access requires HTTPS or localhost.');
            return false;
        }
        acquiringAudioRef.current = true;
        try {
            let stream;
            try {
                stream = await navigator.mediaDevices.getUserMedia({ audio: getAudioConstraints(micId) });
            } catch (constraintErr) {
                if (constraintErr.name === 'NotAllowedError' || constraintErr.name === 'PermissionDeniedError') {
                    throw constraintErr;
                }
                try {
                    stream = await navigator.mediaDevices.getUserMedia({
                        audio: micId ? { deviceId: { exact: micId } } : true
                    });
                } catch (deviceErr) {
                    if (deviceErr.name === 'NotAllowedError' || deviceErr.name === 'PermissionDeniedError' || !micId) {
                        throw deviceErr;
                    }
                    stream = await navigator.mediaDevices.getUserMedia({ audio: true });
                }
            }
            const newTrack = stream.getAudioTracks()[0];
            if (!newTrack) return false;
            if (!mountedRef.current) { stream.getTracks().forEach(t => t.stop()); return false; }

            if (!localStreamRef.current) {
                localStreamRef.current = new MediaStream([newTrack]);
            } else {
                const oldTrack = localStreamRef.current.getAudioTracks()[0];
                if (oldTrack) {
                    localStreamRef.current.removeTrack(oldTrack);
                    try { oldTrack.stop(); } catch (e) {}
                }
                localStreamRef.current.addTrack(newTrack);
            }
            newTrack.enabled = true;
            const nextStream = new MediaStream(localStreamRef.current.getTracks());
            localStreamRef.current = nextStream;
            setLocalStream(nextStream);
            setAudioEnabled(true);
            setPermissionDenied(false);
            setMediaError('');
            startAudioVisualizer(nextStream);
            if (screenStreamRef.current?.getAudioTracks?.().length) {
                startScreenAudioMix(screenStreamRef.current, newTrack);
            } else {
                onTrackReplaced?.('audio', newTrack);
            }
            loadDevices();
            return true;
        } catch (err) {
            if (err.name === 'NotAllowedError' || err.name === 'PermissionDeniedError') {
                setPermissionDenied(true);
            }
            setMediaError(getFriendlyMediaError(err, 'Microphone'));
            setAudioEnabled(false);
            return false;
        } finally {
            acquiringAudioRef.current = false;
        }
    }, [selectedMicrophone, onTrackReplaced, startAudioVisualizer, startScreenAudioMix, loadDevices]);

    const switchMicrophone = useCallback(async (deviceId) => {
        setSelectedMicrophone(deviceId);
        if (!localStreamRef.current) {
            await acquireAudioTrack(deviceId);
            return;
        }
        try {
            let stream;
            try {
                stream = await navigator.mediaDevices.getUserMedia({ audio: getAudioConstraints(deviceId) });
            } catch (constraintErr) {
                if (constraintErr.name === 'NotAllowedError' || constraintErr.name === 'PermissionDeniedError') {
                    throw constraintErr;
                }
                stream = await navigator.mediaDevices.getUserMedia({
                    audio: deviceId ? { deviceId: { exact: deviceId } } : true
                });
            }
            const newTrack = stream.getAudioTracks()[0];
            if (!newTrack) return;
            if (!mountedRef.current) { stream.getTracks().forEach(t => t.stop()); return; }

            const oldTrack = localStreamRef.current.getAudioTracks()[0];
            const shouldEnable = oldTrack?.__isFallback ? true : audioEnabled;
            if (oldTrack) { localStreamRef.current.removeTrack(oldTrack); try { oldTrack.stop(); } catch (e) {} }
            localStreamRef.current.addTrack(newTrack);
            newTrack.enabled = shouldEnable;
            const nextStream = new MediaStream(localStreamRef.current.getTracks());
            localStreamRef.current = nextStream;
            setAudioEnabled(shouldEnable);
            setLocalStream(nextStream);
            setMediaError('');
            startAudioVisualizer(nextStream);
            if (screenStreamRef.current?.getAudioTracks?.().length) {
                startScreenAudioMix(screenStreamRef.current, newTrack);
            } else {
                onTrackReplaced?.('audio', newTrack);
            }
        } catch (err) {
            setMediaError(getFriendlyMediaError(err, 'Microphone'));
        }
    }, [audioEnabled, acquireAudioTrack, startAudioVisualizer, startScreenAudioMix, onTrackReplaced]);

    const switchSpeaker = useCallback(async (deviceId) => {
        setSelectedSpeaker(deviceId);
        document.querySelectorAll('audio, video').forEach(el => {
            if (typeof el.setSinkId === 'function') el.setSinkId(deviceId).catch(() => {});
        });
    }, []);

    const toggleVideo = useCallback(() => {
        const track = localStreamRef.current?.getVideoTracks?.()[0];
        if (track && track.readyState === 'live' && !track.__isFallback) {
            track.enabled = !track.enabled;
            setVideoEnabled(track.enabled);
            setMediaError('');
            return track.enabled;
        }
        // Recover missing, ended, or synthetic fallback camera tracks on user click
        acquireVideoTrack(selectedCamera);
        return false;
    }, [acquireVideoTrack, selectedCamera]);

    const toggleAudio = useCallback(() => {
        const track = localStreamRef.current?.getAudioTracks?.()[0];
        if (track && track.readyState === 'live' && !track.__isFallback) {
            track.enabled = !track.enabled;
            setAudioEnabled(track.enabled);
            setMediaError('');
            return track.enabled;
        }
        // Recover missing, ended, or synthetic fallback microphone tracks on user click
        acquireAudioTrack(selectedMicrophone);
        return false;
    }, [acquireAudioTrack, selectedMicrophone]);

    const muteAudio = useCallback(() => {
        const tracks = localStreamRef.current?.getAudioTracks?.() || [];
        tracks.forEach((t) => { t.enabled = false; });
        setAudioEnabled(false);
        return false;
    }, []);

    const stopScreenShare = useCallback(() => {
        cleanupScreenAudioMixer();
        if (!screenStreamRef.current) return;
        screenStreamRef.current.getTracks().forEach(t => {
            try {
                t.onended = null;
                t.stop();
            } catch (e) {}
        });
        screenStreamRef.current = null;
        setScreenStream(null);
        setIsScreenSharing(false);

        // Switch back to camera video track and pure mic audio track
        const cam = localStreamRef.current?.getVideoTracks()[0];
        if (cam) {
            onTrackReplaced?.('video', cam, { isScreenSharing: false });
        } else {
            onTrackReplaced?.('video', null, { isScreenSharing: false });
        }
        const mic = localStreamRef.current?.getAudioTracks()[0] || null;
        onTrackReplaced?.('audio', mic);
        onScreenShareEnded?.();
    }, [cleanupScreenAudioMixer, onTrackReplaced, onScreenShareEnded]);

    const startScreenShare = useCallback(async () => {
        try {
            // First attempt with displaySurface and audio capture
            let stream;
            try {
                stream = await navigator.mediaDevices.getDisplayMedia({
                    video: {
                        cursor: "always",
                        displaySurface: "monitor"
                    },
                    audio: true
                });
            } catch (errWithAudio) {
                // Graceful fallback to video-only if audio capture is unsupported on user's window/OS
                stream = await navigator.mediaDevices.getDisplayMedia({
                    video: {
                        cursor: "always"
                    }
                });
            }

            if (!stream) return null;
            const track = stream.getVideoTracks()[0];
            if (!track) return null;

            // Step 3: Content hint 'detail' optimizes text rendering / sharpness
            if ('contentHint' in track) {
                try {
                    track.contentHint = 'detail';
                } catch (e) {
                    console.debug('[useMedia] contentHint detail unsupported:', e);
                }
            }

            screenStreamRef.current = stream;
            setScreenStream(stream);
            setIsScreenSharing(true);

            // Handle when user stops sharing via browser's native floating banner
            track.onended = () => {
                stopScreenShare();
            };

            onTrackReplaced?.('video', track, { isScreenSharing: true });
            if (stream.getAudioTracks().length > 0) {
                startScreenAudioMix(stream);
            }
            return stream;
        } catch (e) {
            console.warn('[useMedia] Screen share cancelled or rejected:', e);
            return null;
        }
    }, [onTrackReplaced, startScreenAudioMix, stopScreenShare]);

    const stopAllMedia = useCallback(() => {
        cleanupScreenAudioMixer();
        stopAudioVisualizer();
        localStreamRef.current?.getTracks().forEach(t => { try { t.stop(); } catch (e) {} });
        if (screenStreamRef.current) {
            screenStreamRef.current.getTracks().forEach(t => {
                try { t.onended = null; t.stop(); } catch (e) {}
            });
            screenStreamRef.current = null;
        }
    }, [cleanupScreenAudioMixer, stopAudioVisualizer]);

    useEffect(() => {
        mountedRef.current = true;
        navigator.mediaDevices?.addEventListener?.('devicechange', loadDevices);
        return () => {
            mountedRef.current = false;
            navigator.mediaDevices?.removeEventListener?.('devicechange', loadDevices);
            stopAllMedia();
        };
    }, [loadDevices, stopAllMedia]);

    return {
        localStream, screenStream, videoEnabled, audioEnabled, isScreenSharing, permissionDenied, mediaError, setMediaError,
        videoDevices, audioInputDevices, audioOutputDevices, selectedCamera, selectedMicrophone, selectedSpeaker,
        audioVolume, showMutedHint, setShowMutedHint, initMedia, joinWithoutMedia, loadDevices, switchCamera, switchMicrophone, switchSpeaker,
        toggleVideo, toggleAudio, muteAudio, startScreenShare, stopScreenShare, stopAudioVisualizer, stopAllMedia
    };
}
