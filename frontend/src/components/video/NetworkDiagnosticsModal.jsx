import React from "react";
import Box from "@mui/material/Box";
import Typography from "@mui/material/Typography";
import Divider from "@mui/material/Divider";
import CheckCircleOutlinedIcon from "@mui/icons-material/CheckCircleOutlined";
import InfoOutlinedIcon from "@mui/icons-material/InfoOutlined";
import Modal from "../ui/Modal";
import Button from "../ui/Button";
import { useThemeMode } from "../../contexts/ThemeContext";

export default function NetworkDiagnosticsModal({ open, onClose, statsSummary = {}, overallQuality = "Good" }) {
  const themeContext = useThemeMode();
  const tokens = themeContext?.tokens || {};
  const isDark = Boolean(themeContext?.isDark);
  const c = tokens?.colors || {};

  const hasStats = statsSummary && (statsSummary.rtt > 0 || Number(statsSummary.bitrate) > 0 || Number(statsSummary.fps) > 0);
  const rtt = statsSummary?.rtt ?? 0;
  const loss = statsSummary?.loss ?? "0.0";
  const bitrate = statsSummary?.bitrate ?? 0;
  const fps = statsSummary?.fps ?? 0;
  const codec = statsSummary?.codec || "Negotiating...";
  const transport = statsSummary?.transport || "Direct UDP P2P (max-bundle)";

  const getStatusColor = () => {
    if (overallQuality === "Poor") return "#ef4444";
    if (overallQuality === "Weak") return "#f59e0b";
    return "#10b981";
  };

  const getStatusText = () => {
    if (overallQuality === "Poor") return "High Latency or Packet Loss";
    if (overallQuality === "Weak") return "Moderate Network Fluctuations";
    return "Optimal P2P Mesh Connection";
  };

  const metrics = [
    {
      label: "Round Trip Time (Ping / RTT)",
      value: hasStats ? `${rtt} ms` : "Measuring...",
      benchmark: "< 50 ms ideal",
      status: !hasStats ? "Pending" : rtt < 80 ? "Optimal" : rtt < 180 ? "Normal" : "Slow",
      color: !hasStats ? "#94a3b8" : rtt < 80 ? "#10b981" : rtt < 180 ? "#f59e0b" : "#ef4444"
    },
    {
      label: "Packet Loss Rate",
      value: hasStats ? `${loss}%` : "0.0%",
      benchmark: "< 1.0% ideal",
      status: parseFloat(loss) < 1.0 ? "Pristine" : parseFloat(loss) < 4.0 ? "Acceptable" : "Degraded",
      color: parseFloat(loss) < 1.0 ? "#10b981" : parseFloat(loss) < 4.0 ? "#f59e0b" : "#ef4444"
    },
    {
      label: "Video Bitrate",
      value: bitrate > 0 ? `${bitrate} kbps` : hasStats ? "Audio / Idle" : "Measuring...",
      benchmark: "600 - 1800 kbps",
      status: bitrate > 0 ? "Active" : "Standby",
      color: "#3b82f6"
    },
    {
      label: "Video Frame Rate",
      value: fps > 0 ? `${fps} FPS` : hasStats ? "Camera off" : "Measuring...",
      benchmark: "Up to 30 FPS",
      status: fps >= 24 ? "Smooth" : fps > 0 ? "Adaptive" : "Idle",
      color: fps >= 24 ? "#10b981" : "#f59e0b"
    },
    {
      label: "Video / Audio Codecs",
      value: codec,
      benchmark: "DTLS-SRTP Encrypted",
      status: hasStats ? "Negotiated" : "Pending",
      color: "#8b5cf6"
    },
    {
      label: "Network Transport",
      value: transport,
      benchmark: "Single-port multiplexed",
      status: transport.includes("Relay") ? "TURN Relay" : "P2P Direct",
      color: transport.includes("Relay") ? "#f59e0b" : "#10b981"
    }
  ];

  return (
    <Modal
      open={open}
      onClose={onClose}
      title="Call Health & Network Diagnostics"
      description="Live telemetry measured from active WebRTC PeerConnections. Encrypted peer-to-peer (DTLS-SRTP). Server only handles signaling."
      maxWidth="sm"
      actions={
        <Button variant="primary" size="small" onClick={onClose}>
          Close
        </Button>
      }
    >
      <Box sx={{ display: "flex", flexDirection: "column", gap: 2, pt: 1 }}>
        {/* Overall Status Card */}
        <Box
          sx={{
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            p: 2,
            borderRadius: "12px",
            bgcolor: isDark ? "rgba(255, 255, 255, 0.04)" : "#f8fafc",
            border: `1px solid ${getStatusColor()}40`
          }}
        >
          <Box sx={{ display: "flex", alignItems: "center", gap: 1.5 }}>
            <Box
              sx={{
                width: 12,
                height: 12,
                borderRadius: "50%",
                bgcolor: getStatusColor(),
                boxShadow: `0 0 10px ${getStatusColor()}`
              }}
            />
            <Box>
              <Typography sx={{ fontWeight: 700, fontSize: "14px", color: c.textHeading }}>
                Connection State: {overallQuality}
              </Typography>
              <Typography sx={{ fontSize: "12px", color: c.textMuted }}>
                {getStatusText()}
              </Typography>
            </Box>
          </Box>
          <Box
            sx={{
              display: "flex",
              alignItems: "center",
              gap: 0.5,
              px: 1.5,
              py: 0.5,
              borderRadius: "20px",
              bgcolor: `${getStatusColor()}20`,
              color: getStatusColor(),
              fontSize: "12px",
              fontWeight: 700
            }}
          >
            <CheckCircleOutlinedIcon sx={{ fontSize: 16 }} />
            <span>P2P Encrypted</span>
          </Box>
        </Box>

        {/* Metrics Table */}
        <Box
          sx={{
            display: "flex",
            flexDirection: "column",
            gap: 1.2,
            maxHeight: "320px",
            overflowY: "auto"
          }}
        >
          {metrics.map((m, idx) => (
            <React.Fragment key={m.label}>
              <Box
                sx={{
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "space-between",
                  py: 0.8
                }}
              >
                <Box>
                  <Typography sx={{ fontSize: "13px", fontWeight: 600, color: c.textHeading }}>
                    {m.label}
                  </Typography>
                  <Typography sx={{ fontSize: "11px", color: c.textMuted }}>
                    Target: {m.benchmark}
                  </Typography>
                </Box>
                <Box sx={{ textAlign: "right" }}>
                  <Typography
                    sx={{
                      fontSize: "14px",
                      fontWeight: 700,
                      fontFamily: "monospace",
                      color: m.color
                    }}
                  >
                    {m.value}
                  </Typography>
                  <Typography
                    sx={{
                      fontSize: "11px",
                      fontWeight: 600,
                      color: m.color
                    }}
                  >
                    {m.status}
                  </Typography>
                </Box>
              </Box>
              {idx < metrics.length - 1 && (
                <Divider sx={{ borderColor: c.border, opacity: 0.5 }} />
              )}
            </React.Fragment>
          ))}
        </Box>

        {/* Informational Footer */}
        <Box
          sx={{
            display: "flex",
            alignItems: "center",
            gap: 1,
            p: 1.5,
            borderRadius: "8px",
            bgcolor: isDark ? "rgba(59, 130, 246, 0.08)" : "#eff6ff",
            color: "#3b82f6",
            fontSize: "12px"
          }}
        >
          <InfoOutlinedIcon sx={{ fontSize: 18, flexShrink: 0 }} />
          <span>
            Adaptive Bitrate Control is continuously optimizing your video encoder according to participant count and prioritizing audio.
          </span>
        </Box>
      </Box>
    </Modal>
  );
}
