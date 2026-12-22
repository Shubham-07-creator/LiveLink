import { useState, useEffect, useRef } from "react";

/**
 * useVoiceActivity Hook
 * Detects voice activity in real time using the Web Audio API AnalyserNode.
 * Operates entirely on client-side DSP with zero CPU overhead.
 * 
 * @param {MediaStream|null} localStream - User's local media stream
 * @param {boolean} isAudioMuted - Whether local mic is muted
 * @param {Array<{id: string, stream: MediaStream}>} remotePeers - Active remote peers with streams
 * @returns {{ localSpeaking: boolean, speakingPeers: Object.<string, boolean> }}
 */
export default function useVoiceActivity(localStream, isAudioMuted, remotePeers = []) {
  const [localSpeaking, setLocalSpeaking] = useState(false);
  const [speakingPeers, setSpeakingPeers] = useState({});

  const audioCtxRef = useRef(null);
  const localAnalyserRef = useRef(null);
  const localSourceRef = useRef(null);
  const remoteAnalysersRef = useRef(new Map());
  const rafIdRef = useRef(null);
  const lastLocalSpeakingRef = useRef(false);
  const lastSpeakingPeersRef = useRef({});

  // Initialize AudioContext lazily on user gesture/stream availability
  const getAudioContext = () => {
    if (!audioCtxRef.current || audioCtxRef.current.state === "closed") {
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      if (AudioCtx) {
        audioCtxRef.current = new AudioCtx();
      }
    }
    if (audioCtxRef.current && audioCtxRef.current.state === "suspended") {
      audioCtxRef.current.resume().catch(() => {});
    }
    return audioCtxRef.current;
  };

  // Setup Local Stream Voice Activity Detection
  useEffect(() => {
    if (!localStream || isAudioMuted) {
      setLocalSpeaking(false);
      if (localSourceRef.current) {
        try { localSourceRef.current.disconnect(); } catch (e) {}
        localSourceRef.current = null;
      }
      return;
    }

    const audioTracks = localStream.getAudioTracks();
    if (audioTracks.length === 0 || !audioTracks[0].enabled) {
      setLocalSpeaking(false);
      return;
    }

    const ctx = getAudioContext();
    if (!ctx) return;

    try {
      const analyser = ctx.createAnalyser();
      analyser.fftSize = 256;
      analyser.smoothingTimeConstant = 0.4;
      const source = ctx.createMediaStreamSource(localStream);
      source.connect(analyser);

      localAnalyserRef.current = analyser;
      localSourceRef.current = source;
    } catch (e) {
      // Audio node connection may fail if stream ends
    }

    return () => {
      if (localSourceRef.current) {
        try { localSourceRef.current.disconnect(); } catch (e) {}
        localSourceRef.current = null;
      }
    };
  }, [localStream, isAudioMuted]);

  // Setup Remote Peers Voice Activity Detection
  useEffect(() => {
    const ctx = getAudioContext();
    if (!ctx) return;

    const currentMap = remoteAnalysersRef.current;
    const getPeerId = (p) => p?.socketId || p?.id;
    const activePeerIds = new Set(remotePeers.map(getPeerId).filter(Boolean));

    // Cleanup disconnected peers
    for (const [peerId, obj] of currentMap.entries()) {
      if (!activePeerIds.has(peerId)) {
        try { obj.source.disconnect(); } catch (e) {}
        currentMap.delete(peerId);
      }
    }

    // Connect new peers (remoteVideos objects use socketId)
    remotePeers.forEach(peer => {
      const peerId = getPeerId(peer);
      if (peerId && !currentMap.has(peerId) && peer.stream) {
        const audioTracks = peer.stream.getAudioTracks();
        if (audioTracks.length > 0) {
          try {
            const analyser = ctx.createAnalyser();
            analyser.fftSize = 256;
            analyser.smoothingTimeConstant = 0.4;
            const source = ctx.createMediaStreamSource(peer.stream);
            source.connect(analyser);
            currentMap.set(peerId, { analyser, source });
          } catch (e) {
            // Safe ignore if track is not yet playable
          }
        }
      }
    });
  }, [remotePeers]);

  // Continuous loop to measure RMS volume with throttling (every ~100ms), only updating state on real changes
  useEffect(() => {
    let isRunning = true;
    let lastCheck = 0;
    const SPEECH_THRESHOLD = 18; // RMS threshold for active speech

    const checkVolume = (now) => {
      if (!isRunning) return;

      if (now - lastCheck >= 100) {
        lastCheck = now;

        // Check local
        let nextLocal = false;
        if (localAnalyserRef.current && !isAudioMuted) {
          const buffer = new Uint8Array(localAnalyserRef.current.frequencyBinCount);
          localAnalyserRef.current.getByteFrequencyData(buffer);
          let sum = 0;
          for (let i = 0; i < buffer.length; i++) {
            sum += buffer[i];
          }
          nextLocal = (sum / buffer.length) > SPEECH_THRESHOLD;
        }
        if (nextLocal !== lastLocalSpeakingRef.current) {
          lastLocalSpeakingRef.current = nextLocal;
          setLocalSpeaking(nextLocal);
        }

        // Check remotes
        if (remoteAnalysersRef.current.size > 0) {
          const newSpeaking = {};
          remoteAnalysersRef.current.forEach((obj, peerId) => {
            const buffer = new Uint8Array(obj.analyser.frequencyBinCount);
            obj.analyser.getByteFrequencyData(buffer);
            let sum = 0;
            for (let i = 0; i < buffer.length; i++) {
              sum += buffer[i];
            }
            newSpeaking[peerId] = (sum / buffer.length) > SPEECH_THRESHOLD;
          });
          const prev = lastSpeakingPeersRef.current;
          const prevKeys = Object.keys(prev);
          const nextKeys = Object.keys(newSpeaking);
          const changed = prevKeys.length !== nextKeys.length || nextKeys.some(k => prev[k] !== newSpeaking[k]);
          if (changed) {
            lastSpeakingPeersRef.current = newSpeaking;
            setSpeakingPeers(newSpeaking);
          }
        } else if (Object.keys(lastSpeakingPeersRef.current).length > 0) {
          lastSpeakingPeersRef.current = {};
          setSpeakingPeers({});
        }
      }

      rafIdRef.current = requestAnimationFrame(checkVolume);
    };

    rafIdRef.current = requestAnimationFrame(checkVolume);

    return () => {
      isRunning = false;
      if (rafIdRef.current) cancelAnimationFrame(rafIdRef.current);
    };
  }, [isAudioMuted]);

  // Global teardown & user-gesture resume for browsers that suspend Web Audio before first click
  useEffect(() => {
    const resumeIfSuspended = () => {
      if (audioCtxRef.current && audioCtxRef.current.state === "suspended") {
        audioCtxRef.current.resume().catch(() => {});
      }
    };
    window.addEventListener("pointerdown", resumeIfSuspended);
    window.addEventListener("keydown", resumeIfSuspended);
    window.addEventListener("touchstart", resumeIfSuspended);
    return () => {
      window.removeEventListener("pointerdown", resumeIfSuspended);
      window.removeEventListener("keydown", resumeIfSuspended);
      window.removeEventListener("touchstart", resumeIfSuspended);
      if (audioCtxRef.current && audioCtxRef.current.state !== "closed") {
        try { audioCtxRef.current.close(); } catch (e) {}
      }
    };
  }, []);

  return { localSpeaking, speakingPeers };
}
