import { useState, useRef, useEffect, useCallback } from 'react';

export default function useStats({ peersRef, isCallActive, onQualityAdjustmentNeeded } = {}) {
    const [overallQuality, setOverallQuality] = useState('Good');
    const [statsSummary, setStatsSummary] = useState({
        rtt: 0,
        loss: '0.0',
        bitrate: 0,
        fps: 0,
        codec: 'VP8 / Opus',
        transport: 'Checking...'
    });
    const [peerQualities, setPeerQualities] = useState({}); // peerId -> { quality, rtt, loss, bitrate }
    const [activeSpeakingPeers, setActiveSpeakingPeers] = useState({}); // peerId -> boolean

    const prevBytesRef = useRef({}); // peerId -> { bytes, time }
    const consecutiveGoodCountRef = useRef(0);
    const intervalRef = useRef(null);

    const pollStats = useCallback(async () => {
        if (!peersRef?.current) return;

        let totalRtt = 0;
        let rttCount = 0;
        let totalLost = 0;
        let totalReceived = 0;
        let totalBitrate = 0;
        let fpsTotal = 0;
        let fpsCount = 0;
        let detectedCodec = '';
        let detectedTransport = '';
        const newPeerQualities = {};
        const speakingMap = {};

        const entries = Object.entries(peersRef.current);
        for (const [peerId, peer] of entries) {
            const pc = peer.pc;
            if (!pc || (pc.connectionState !== 'connected' && pc.iceConnectionState !== 'connected')) {
                continue;
            }

            try {
                const stats = await pc.getStats();
                let peerRtt = 0;
                let peerLost = 0;
                let peerReceived = 0;
                let currentBytesSent = 0;
                let currentTimestamp = 0;

                for (const report of stats.values()) {
                    if (report.type === 'candidate-pair' && report.state === 'succeeded') {
                        if (typeof report.currentRoundTripTime === 'number') {
                            peerRtt = Math.round(report.currentRoundTripTime * 1000);
                            totalRtt += peerRtt;
                            rttCount++;
                        }
                        if (report.nominated || !detectedTransport) {
                            const localCand = report.localCandidateId ? stats.get(report.localCandidateId) : null;
                            const remoteCand = report.remoteCandidateId ? stats.get(report.remoteCandidateId) : null;
                            if (localCand?.candidateType === 'relay' || remoteCand?.candidateType === 'relay') {
                                detectedTransport = 'TURN Relay (Symmetric NAT)';
                            } else if (localCand?.candidateType) {
                                const proto = (localCand.protocol || 'UDP').toUpperCase();
                                detectedTransport = `Direct ${proto} P2P (${localCand.candidateType})`;
                            }
                        }
                    }
                    if (report.type === 'outbound-rtp' && report.kind === 'video') {
                        currentBytesSent = report.bytesSent || 0;
                        currentTimestamp = report.timestamp || Date.now();
                        if (typeof report.framesPerSecond === 'number' && report.framesPerSecond > 0) {
                            fpsTotal += report.framesPerSecond;
                            fpsCount++;
                        }
                        if (report.codecId && !detectedCodec) {
                            const codecInfo = stats.get(report.codecId);
                            if (codecInfo?.mimeType) {
                                detectedCodec = codecInfo.mimeType.replace(/^video\//i, '').toUpperCase();
                            }
                        }
                    }
                    if (report.type === 'inbound-rtp') {
                        if (typeof report.packetsLost === 'number') {
                            peerLost += report.packetsLost;
                            totalLost += report.packetsLost;
                        }
                        if (typeof report.packetsReceived === 'number') {
                            peerReceived += report.packetsReceived;
                            totalReceived += report.packetsReceived;
                        }
                        if (report.kind === 'audio' && typeof report.audioLevel === 'number') {
                            if (report.audioLevel > 0.04) {
                                speakingMap[peerId] = true;
                            }
                        }
                    }
                }

                // Compute outgoing bitrate in kbps
                let peerBitrate = 0;
                const prev = prevBytesRef.current[peerId];
                if (prev && currentBytesSent > prev.bytes && currentTimestamp > prev.time) {
                    const durationSec = (currentTimestamp - prev.time) / 1000;
                    peerBitrate = Math.round(((currentBytesSent - prev.bytes) * 8) / (durationSec * 1000));
                }
                prevBytesRef.current[peerId] = { bytes: currentBytesSent, time: currentTimestamp };
                totalBitrate += peerBitrate;

                const peerLossRate = peerReceived > 0 
                    ? ((peerLost / (peerReceived + peerLost)) * 100).toFixed(1) 
                    : '0.0';

                let quality = 'Good';
                if (peerRtt > 300 || parseFloat(peerLossRate) > 8) {
                    quality = 'Poor';
                } else if (peerRtt > 150 || parseFloat(peerLossRate) > 3) {
                    quality = 'Weak';
                }

                newPeerQualities[peerId] = { quality, rtt: peerRtt, loss: peerLossRate, bitrate: peerBitrate };
            } catch (e) {
                // Ignore stats errors during peer renegotiation/teardown
            }
        }

        if (rttCount > 0) {
            const avgRtt = Math.round(totalRtt / rttCount);
            const overallLossRate = totalReceived > 0 
                ? ((totalLost / (totalReceived + totalLost)) * 100).toFixed(1) 
                : '0.0';
            const avgFps = fpsCount > 0 ? Math.round(fpsTotal / fpsCount) : 0;

            let currentQuality = 'Good';
            if (avgRtt > 300 || parseFloat(overallLossRate) > 8) {
                currentQuality = 'Poor';
            } else if (avgRtt > 150 || parseFloat(overallLossRate) > 3) {
                currentQuality = 'Weak';
            }

            setOverallQuality(currentQuality);
            setStatsSummary({
                rtt: avgRtt,
                loss: overallLossRate,
                bitrate: totalBitrate,
                fps: avgFps,
                codec: detectedCodec ? `${detectedCodec} / Opus 48kHz` : 'VP8 / Opus 48kHz',
                transport: detectedTransport || 'Direct UDP P2P'
            });
            setPeerQualities(newPeerQualities);

            // Phase 2 Adaptive Quality triggers:
            // If Poor: downgrade immediately.
            // If Good for 15s (5 polls of 3s): gradually upgrade.
            if (currentQuality === 'Poor') {
                consecutiveGoodCountRef.current = 0;
                onQualityAdjustmentNeeded?.('downgrade');
            } else if (currentQuality === 'Good') {
                consecutiveGoodCountRef.current += 1;
                if (consecutiveGoodCountRef.current >= 5) {
                    onQualityAdjustmentNeeded?.('upgrade');
                    consecutiveGoodCountRef.current = 0;
                }
            } else {
                consecutiveGoodCountRef.current = 0;
            }
        }

        setActiveSpeakingPeers(speakingMap);
    }, [peersRef, onQualityAdjustmentNeeded]);

    useEffect(() => {
        if (!isCallActive) return;

        intervalRef.current = setInterval(pollStats, 3000);
        return () => {
            if (intervalRef.current) clearInterval(intervalRef.current);
        };
    }, [isCallActive, pollStats]);

    return {
        overallQuality,
        statsSummary,
        peerQualities,
        activeSpeakingPeers
    };
}
