import React, { useRef, useEffect } from "react";
import { Box, Typography, IconButton, Tooltip, Avatar } from "@mui/material";
import MicOffOutlinedIcon from "@mui/icons-material/MicOffOutlined";
import PushPinOutlinedIcon from "@mui/icons-material/PushPinOutlined";
import PushPinIcon from "@mui/icons-material/PushPin";
import StarOutlineOutlinedIcon from "@mui/icons-material/StarOutlineOutlined";
import StarIcon from "@mui/icons-material/Star";
import PictureInPictureAltOutlinedIcon from "@mui/icons-material/PictureInPictureAltOutlined";
import PanToolOutlinedIcon from "@mui/icons-material/PanToolOutlined";
import SignalCellularAltOutlinedIcon from "@mui/icons-material/SignalCellularAltOutlined";
import { getInitials, getAvatarColor } from "../../utils/audioChimes";
import tokens from "../../tokens";

export default function VideoTile({
  stream,
  name,
  avatar,
  isLocal,
  isHost,
  isMuted,
  isVideoOff,
  isSpeaking,
  isPinned,
  isSpotlighted,
  isHandRaised,
  isScreenShare = false,
  showSpotlight = false,
  networkQuality = "Good",
  selectedSpeaker = "",
  trackSignature = "",
  onAudioAutoplayBlocked,
  onPin,
  onSpotlight
}) {
  const videoRef = useRef(null);
  const audioRef = useRef(null);
  const callTokens = tokens?.colors?.call || tokens?.call || {};

  // Auto-detect whether this tile contains a screen share track (either locally marked, contentHint detail, or remote displaySurface/label)
  const videoTrack = stream?.getVideoTracks?.()[0];
  const isScreen = Boolean(
    isScreenShare ||
    videoTrack?.contentHint === "detail" ||
    videoTrack?.getSettings?.()?.displaySurface !== undefined ||
    /screen|window|monitor|display/i.test(videoTrack?.label || "")
  );

  useEffect(() => {
    const videoEl = videoRef.current;
    if (!videoEl || !stream) return;

    if (videoEl.srcObject !== stream) {
      videoEl.srcObject = stream;
    }

    const playVideo = () => {
      if (isVideoOff) return;
      videoEl.play().catch((err) => {
        if (err?.name !== "AbortError") {
          console.warn("[VideoTile] Video play deferred:", err?.message);
        }
      });
    };

    videoEl.onloadedmetadata = playVideo;
    if (!isVideoOff) {
      playVideo();
    }

    return () => {
      if (videoEl) videoEl.onloadedmetadata = null;
    };
  }, [stream, isVideoOff, trackSignature]);

  useEffect(() => {
    if (isLocal) return;
    const audioEl = audioRef.current;
    if (!audioEl || !stream) return;

    let cancelled = false;
    const gestureHandler = { fn: null };

    const removeGestureRetry = () => {
      if (!gestureHandler.fn) return;
      window.removeEventListener("pointerdown", gestureHandler.fn);
      window.removeEventListener("keydown", gestureHandler.fn);
      window.removeEventListener("touchstart", gestureHandler.fn);
      gestureHandler.fn = null;
    };

    const applySink = () => {
      if (selectedSpeaker && typeof audioEl.setSinkId === "function") {
        audioEl.setSinkId(selectedSpeaker).catch((err) => {
          console.warn("[VideoTile] setSinkId failed:", err?.message);
        });
      }
    };

    const attemptAudioPlay = () => {
      if (cancelled || !audioEl.srcObject) return;
      const hasAudioTracks = stream.getAudioTracks && stream.getAudioTracks().length > 0;
      if (!hasAudioTracks) return;

      applySink();
      const playPromise = audioEl.play();
      if (playPromise && typeof playPromise.then === "function") {
        playPromise
          .then(() => {
            if (!cancelled) {
              removeGestureRetry();
              onAudioAutoplayBlocked?.(false);
            }
          })
          .catch((err) => {
            if (cancelled || err?.name === "AbortError") return;
            console.warn("[VideoTile] Remote audio play deferred pending gesture:", err?.message);
            if (err?.name === "NotAllowedError") {
              onAudioAutoplayBlocked?.(true);
              if (!gestureHandler.fn) {
                gestureHandler.fn = () => {
                  removeGestureRetry();
                  attemptAudioPlay();
                };
                window.addEventListener("pointerdown", gestureHandler.fn);
                window.addEventListener("keydown", gestureHandler.fn);
                window.addEventListener("touchstart", gestureHandler.fn);
              }
            }
          });
      }
    };

    if (audioEl.srcObject !== stream) {
      audioEl.srcObject = stream;
    }
    audioEl.muted = false;

    const handleAddTrack = (e) => {
      if (e?.track?.kind === "audio") {
        attemptAudioPlay();
      }
    };

    audioEl.onloadedmetadata = attemptAudioPlay;
    stream.addEventListener?.("addtrack", handleAddTrack);
    attemptAudioPlay();

    return () => {
      cancelled = true;
      audioEl.onloadedmetadata = null;
      stream.removeEventListener?.("addtrack", handleAddTrack);
      removeGestureRetry();
    };
  }, [isLocal, stream, selectedSpeaker, trackSignature, onAudioAutoplayBlocked]);

  const handlePiP = async (e) => {
    e.stopPropagation();
    if (videoRef.current && document.pictureInPictureEnabled) {
      try {
        if (document.pictureInPictureElement) {
          await document.exitPictureInPicture();
        } else {
          await videoRef.current.requestPictureInPicture();
        }
      } catch (err) {
        console.warn("PiP error:", err);
      }
    }
  };

  const getQualityColor = () => {
    if (networkQuality === "Poor") return tokens?.accent?.dotRed || tokens?.colors?.accent?.dotRed || "#ef4444";
    if (networkQuality === "Weak") return tokens?.accent?.dotAmber || tokens?.colors?.accent?.dotAmber || "#f59e0b";
    return tokens?.accent?.dotGreen || tokens?.colors?.accent?.dotGreen || "#16a34a";
  };

  return (
    <Box
      sx={{
        position: "relative",
        width: "100%",
        height: "100%",
        borderRadius: tokens.radii.tile,
        overflow: "hidden",
        backgroundColor: callTokens.tileBg,
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        border: isSpeaking
          ? `2px solid ${callTokens.activeSpeaker || "#3b82f6"}`
          : isSpotlighted
          ? "2px solid #f59e0b"
          : "1px solid rgba(255, 255, 255, 0.08)",
        boxShadow: isSpeaking ? (callTokens.activeSpeakerGlow || "0 0 0 3px #3b82f6, 0 0 20px rgba(59, 130, 246, 0.5)") : "none",
        animation: isSpeaking ? "pulseGlow 1.8s ease-in-out infinite" : "none",
        transition: `border 0.2s ease, box-shadow 0.2s ease`
      }}
    >
      {/* Video Element (always muted; remote audio plays via dedicated <audio> so camera-off or hero/thumbnail swaps never interrupt sound) */}
      <video
        ref={videoRef}
        autoPlay
        playsInline
        muted={true}
        data-remote={String(!isLocal)}
        style={{
          width: "100%",
          height: "100%",
          objectFit: isScreen ? "contain" : "cover",
          transform: isScreen ? "translateZ(0)" : (isLocal ? "scaleX(-1) translateZ(0)" : "translateZ(0)"),
          willChange: "transform",
          backfaceVisibility: "hidden",
          display: isVideoOff ? "none" : "block",
          backgroundColor: isScreen ? "#000000" : "transparent"
        }}
      />

      {/* Dedicated Remote Audio Element so audio stays live even when remote camera is off */}
      {!isLocal && (
        <audio
          ref={audioRef}
          autoPlay
          playsInline
          data-remote-audio="true"
        />
      )}

      {/* Initials Avatar fallback when camera is off */}
      {isVideoOff && (
        <Box sx={{ display: "flex", flexDirection: "column", alignItems: "center", justifyContent: "center" }}>
          <Avatar
            src={avatar || undefined}
            sx={{
              width: 72,
              height: 72,
              bgcolor: getAvatarColor(name),
              fontSize: "24px",
              fontWeight: 700,
              boxShadow: "0 8px 24px rgba(0, 0, 0, 0.45)"
            }}
          >
            {getInitials(name)}
          </Avatar>
        </Box>
      )}

      {/* Top Left: Pinned & Raised Hand Badges */}
      <Box sx={{ position: "absolute", top: 12, left: 12, display: "flex", gap: 1, zIndex: 5 }}>
        {isHandRaised && (
          <Box
            sx={{
              display: "flex",
              alignItems: "center",
              gap: 0.5,
              px: 1.2,
              py: 0.4,
              borderRadius: tokens.radii.badge,
              bgcolor: callTokens.raiseHandBg,
              color: callTokens.raiseHandColor,
              fontWeight: 700,
              fontSize: "12px"
            }}
          >
            <PanToolOutlinedIcon sx={{ fontSize: "14px" }} />
            <span>Hand raised</span>
          </Box>
        )}
        {isPinned && (
          <Box
            sx={{
              display: "flex",
              alignItems: "center",
              justifyContent: "center",
              width: 28,
              height: 28,
              borderRadius: "50%",
              bgcolor: "rgba(15, 23, 42, 0.75)",
              color: "#60a5fa",
              backdropFilter: "blur(4px)"
            }}
          >
            <PushPinIcon sx={{ fontSize: 16 }} />
          </Box>
        )}
      </Box>

      {/* Top Right: Network Quality Badge & PiP / Pin Buttons */}
      <Box sx={{ position: "absolute", top: 12, right: 12, display: "flex", alignItems: "center", gap: 0.8, zIndex: 5 }}>
        {networkQuality && (
          <Tooltip title={`Network: ${networkQuality}`}>
            <Box
              sx={{
                display: "flex",
                alignItems: "center",
                gap: 0.5,
                px: 1,
                py: 0.3,
                borderRadius: tokens.radii.badge,
                bgcolor: "rgba(15, 23, 42, 0.75)",
                backdropFilter: "blur(4px)",
                color: getQualityColor(),
                fontSize: "12px",
                fontWeight: 600,
                border: "1px solid rgba(255, 255, 255, 0.08)"
              }}
            >
              <SignalCellularAltOutlinedIcon sx={{ fontSize: "15px" }} />
              <span>{networkQuality}</span>
            </Box>
          </Tooltip>
        )}

        {onPin && (
          <Tooltip title={isPinned ? "Unpin tile" : "Pin tile"}>
            <IconButton
              size="small"
              onClick={onPin}
              sx={{
                bgcolor: "rgba(15, 23, 42, 0.75)",
                color: isPinned ? "#60a5fa" : "#ffffff",
                backdropFilter: "blur(4px)",
                "&:hover": { bgcolor: "rgba(15, 23, 42, 0.95)" }
              }}
              aria-label="Pin video"
            >
              {isPinned ? <PushPinIcon fontSize="small" /> : <PushPinOutlinedIcon fontSize="small" />}
            </IconButton>
          </Tooltip>
        )}

        {onSpotlight && showSpotlight && (
          <Tooltip title={isSpotlighted ? "Remove spotlight" : "Spotlight for everyone"}>
            <IconButton
              size="small"
              onClick={onSpotlight}
              sx={{
                bgcolor: "rgba(15, 23, 42, 0.75)",
                color: isSpotlighted ? "#f59e0b" : "#ffffff",
                backdropFilter: "blur(4px)",
                "&:hover": { bgcolor: "rgba(15, 23, 42, 0.95)" }
              }}
              aria-label={isSpotlighted ? "Remove spotlight" : "Spotlight participant"}
            >
              {isSpotlighted ? <StarIcon fontSize="small" /> : <StarOutlineOutlinedIcon fontSize="small" />}
            </IconButton>
          </Tooltip>
        )}

        {document.pictureInPictureEnabled && !isVideoOff && (
          <Tooltip title="Picture in picture">
            <IconButton
              size="small"
              onClick={handlePiP}
              sx={{
                bgcolor: "rgba(15, 23, 42, 0.75)",
                color: "#ffffff",
                backdropFilter: "blur(4px)",
                "&:hover": { bgcolor: "rgba(15, 23, 42, 0.95)" }
              }}
              aria-label="Picture in picture"
            >
              <PictureInPictureAltOutlinedIcon fontSize="small" />
            </IconButton>
          </Tooltip>
        )}
      </Box>

      {/* Bottom Left: Glass Pill Name Tag */}
      <Box
        sx={{
          position: "absolute",
          bottom: 12,
          left: 12,
          display: "flex",
          alignItems: "center",
          gap: 0.8,
          bgcolor: "rgba(15, 23, 42, 0.75)",
          px: 1.4,
          py: 0.5,
          borderRadius: tokens.radii.badge,
          backdropFilter: "blur(8px)",
          border: "1px solid rgba(255, 255, 255, 0.08)",
          zIndex: 5
        }}
      >
        <Typography
          sx={{
            color: tokens.typography.tileName.color,
            fontSize: tokens.typography.tileName.fontSize,
            fontWeight: tokens.typography.tileName.weight
          }}
        >
          {name} {isLocal && "(You)"}
        </Typography>
        {isHost && (
          <Box
            sx={{
              display: "inline-flex",
              alignItems: "center",
              gap: 0.3,
              px: 0.6,
              py: 0.1,
              borderRadius: "4px",
              bgcolor: "rgba(245, 158, 11, 0.2)",
              color: "#fbbf24",
              fontSize: "10px",
              fontWeight: 700,
              border: "1px solid rgba(245, 158, 11, 0.4)"
            }}
          >
            👑 Host
          </Box>
        )}
        {isSpeaking && (
          <Box
            sx={{
              display: "flex",
              alignItems: "flex-end",
              gap: "2.5px",
              height: "12px",
              px: 0.5
            }}
          >
            <Box sx={{ width: "2.5px", height: "100%", bgcolor: "#60a5fa", borderRadius: "1px", animation: "soundWave 0.5s ease-in-out infinite alternate" }} />
            <Box sx={{ width: "2.5px", height: "60%", bgcolor: "#93c5fd", borderRadius: "1px", animation: "soundWave 0.5s ease-in-out 0.15s infinite alternate" }} />
            <Box sx={{ width: "2.5px", height: "80%", bgcolor: "#3b82f6", borderRadius: "1px", animation: "soundWave 0.5s ease-in-out 0.3s infinite alternate" }} />
          </Box>
        )}
        {isMuted && (
          <MicOffOutlinedIcon
            data-testid="tile-muted-icon"
            aria-label={`${name} is muted`}
            sx={{ color: callTokens.offState, fontSize: 16 }}
          />
        )}
      </Box>
    </Box>
  );
}
