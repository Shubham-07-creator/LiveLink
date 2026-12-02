// Audio mixing and MediaRecorder helper for host-side local recording

export class MeetingRecorder {
    constructor() {
        this.mediaRecorder = null;
        this.recordedChunks = [];
        this.audioContext = null;
        this.destination = null;
    }

    startRecording(localStream, remoteVideos = [], screenStream = null) {
        try {
            const AudioCtx = window.AudioContext || window.webkitAudioContext;
            this.audioContext = new AudioCtx();
            if (this.audioContext.state === 'suspended') this.audioContext.resume();
            this.destination = this.audioContext.createMediaStreamDestination();

            // Connect local audio
            if (localStream?.getAudioTracks().length) {
                const localSource = this.audioContext.createMediaStreamSource(localStream);
                localSource.connect(this.destination);
            }

            // Connect all remote participants audio
            remoteVideos.forEach(({ stream }) => {
                if (stream?.getAudioTracks().length) {
                    try {
                        const remoteSource = this.audioContext.createMediaStreamSource(stream);
                        remoteSource.connect(this.destination);
                    } catch (e) {
                        console.warn("Could not connect remote stream to recording:", e);
                    }
                }
            });

            // Prioritize screen share video if active, else primary remote video, else local camera
            const tracks = [...this.destination.stream.getAudioTracks()];
            const activeVideoTrack =
                screenStream?.getVideoTracks?.()[0] ||
                remoteVideos.find(v => v.stream?.getVideoTracks?.().length)?.stream?.getVideoTracks?.()[0] ||
                localStream?.getVideoTracks?.()[0];
            if (activeVideoTrack) {
                tracks.push(activeVideoTrack);
            }

            const mixedStream = new MediaStream(tracks);
            this.recordedChunks = [];

            const hasVideo = tracks.some(t => t.kind === 'video');
            const preferredMime = hasVideo ? 'video/webm;codecs=vp8,opus' : 'audio/webm;codecs=opus';
            const options = MediaRecorder.isTypeSupported(preferredMime)
                ? { mimeType: preferredMime }
                : {};

            this.mediaRecorder = new MediaRecorder(mixedStream, options);
            this.mediaRecorder.ondataavailable = (e) => {
                if (e.data?.size > 0) this.recordedChunks.push(e.data);
            };

            const fileExt = hasVideo ? 'webm' : 'weba';
            const blobType = hasVideo ? 'video/webm' : 'audio/webm';
            this.mediaRecorder.onstop = () => {
                const blob = new Blob(this.recordedChunks, { type: blobType });
                const url = URL.createObjectURL(blob);
                const a = document.createElement('a');
                a.style.display = 'none';
                a.href = url;
                a.download = `LiveLink-Meeting-${Date.now()}.${fileExt}`;
                document.body.appendChild(a);
                a.click();
                setTimeout(() => {
                    document.body.removeChild(a);
                    window.URL.revokeObjectURL(url);
                }, 100);

                if (this.audioContext) {
                    try { this.audioContext.close(); } catch (e) {}
                    this.audioContext = null;
                }
            };

            this.mediaRecorder.start(1000);
            return true;
        } catch (err) {
            console.error("Failed to start recording:", err);
            return false;
        }
    }

    stopRecording() {
        if (this.mediaRecorder && this.mediaRecorder.state !== 'inactive') {
            this.mediaRecorder.stop();
        }
    }
}
