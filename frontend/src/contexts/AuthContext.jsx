import axios from "axios";
import httpStatus from "http-status";
import React, { createContext, useState, useEffect, useCallback } from "react";
import { useNavigate } from "react-router-dom";
import server from "../environment";

export const AuthContext = createContext({});

const client = axios.create({
    baseURL: `${server}/api/v1/users`,
    withCredentials: true
});

// Automatic Bearer Token Interceptor for Reliable Cross-Domain Authorization
client.interceptors.request.use((config) => {
    const token = localStorage.getItem("token");
    if (token) {
        config.headers.Authorization = `Bearer ${token}`;
    }
    return config;
});

// Single-flight 401 token refresh & stale session cleanup
let refreshInFlight = null;
const AUTH_SKIP_REFRESH_REGEX = /\/(login|register|google|refresh_token|forgot_password|reset_password|verify_email)/;

const clearAuthStorageKeys = () => {
    try {
        localStorage.removeItem("token");
        localStorage.removeItem("user_name");
        localStorage.removeItem("user_avatar");
        localStorage.removeItem("user_email");
    } catch (e) {}
};

client.interceptors.response.use(
    (response) => response,
    async (error) => {
        const originalRequest = error?.config;
        const status = error?.response?.status;
        if (
            status === 401 &&
            originalRequest &&
            !originalRequest._retry &&
            !AUTH_SKIP_REFRESH_REGEX.test(originalRequest.url || "") &&
            localStorage.getItem("token")
        ) {
            originalRequest._retry = true;
            try {
                if (!refreshInFlight) {
                    refreshInFlight = client
                        .post("/refresh_token")
                        .then((res) => {
                            const newToken = res.data?.token;
                            if (newToken) {
                                localStorage.setItem("token", newToken);
                            }
                            return newToken;
                        })
                        .finally(() => {
                            refreshInFlight = null;
                        });
                }
                const newToken = await refreshInFlight;
                if (newToken) {
                    originalRequest.headers = originalRequest.headers || {};
                    originalRequest.headers.Authorization = `Bearer ${newToken}`;
                    return client(originalRequest);
                }
            } catch (refreshErr) {
                clearAuthStorageKeys();
                window.dispatchEvent(new Event("livelink-auth-cleared"));
                return Promise.reject(refreshErr);
            }
            clearAuthStorageKeys();
            window.dispatchEvent(new Event("livelink-auth-cleared"));
        }
        return Promise.reject(error);
    }
);

export const authClient = client;

export const AuthProvider = ({ children }) => {
    const [userData, setUserData] = useState(() => {
        try {
            const token = localStorage.getItem("token");
            const name = localStorage.getItem("user_name");
            const email = localStorage.getItem("user_email");
            const avatar = localStorage.getItem("user_avatar");
            if (token && (name || email)) {
                return { name, username: name, email, avatar };
            }
        } catch (e) {}
        return null;
    });

    const router = useNavigate();

    const persistUserData = useCallback((user) => {
        if (!user) return;
        setUserData(user);
        try {
            const resolvedName = user.name || user.username || "";
            if (resolvedName) localStorage.setItem("user_name", resolvedName);
            if (user.avatar) localStorage.setItem("user_avatar", user.avatar);
            if (user.email) localStorage.setItem("user_email", user.email);
        } catch (e) {}
    }, []);

    // Load user profile on startup only if an access token exists
    const getUserProfile = useCallback(async () => {
        const token = localStorage.getItem("token");
        if (!token) return null;
        try {
            const res = await client.get("/profile");
            if (res.status === httpStatus.OK) {
                persistUserData(res.data);
                return res.data;
            }
        } catch (err) {
            console.warn("Could not fetch profile:", err.message);
            return null;
        }
        return null;
    }, [persistUserData]);

    useEffect(() => {
        const handleCleared = () => setUserData(null);
        window.addEventListener("livelink-auth-cleared", handleCleared);
        if (localStorage.getItem("token")) {
            getUserProfile();
        }
        return () => window.removeEventListener("livelink-auth-cleared", handleCleared);
    }, [getUserProfile]);

    const handleRegister = async (arg1, arg2, arg3, arg4 = "", arg5 = "", arg6 = "") => {
        try {
            let payload = {};
            if (typeof arg1 === "object" && arg1 !== null) {
                payload = arg1;
            } else if (typeof arg2 === "string" && arg2.includes("@")) {
                // Positional: (name, email, password, username, phone, avatar)
                payload = { name: arg1, email: arg2, password: arg3, username: arg4, phone: arg5, avatar: arg6 };
            } else {
                // Legacy: (name, username, password, email, phone, avatar)
                payload = { name: arg1, username: arg2, password: arg3, email: arg4, phone: arg5, avatar: arg6 };
            }

            const request = await client.post("/register", payload);
            if (request.status === httpStatus.CREATED || request.status === httpStatus.OK) {
                return request.data.message;
            }
        } catch (err) {
            throw err;
        }
    };

    const handleLogin = async (username, password) => {
        try {
            const request = await client.post("/login", {
                username: username,
                password: password
            });

            if (request.status === httpStatus.OK) {
                localStorage.setItem("token", request.data.token);
                if (request.data.user) {
                    persistUserData(request.data.user);
                } else {
                    await getUserProfile();
                }
                router("/home");
            }
        } catch (err) {
            throw err;
        }
    };

    const handleGoogleAuth = async (credentialOrPayload) => {
        try {
            const credential = typeof credentialOrPayload === "string" 
                ? credentialOrPayload 
                : credentialOrPayload.credential;

            const request = await client.post("/google_auth", {
                credential
            });

            if (request.status === httpStatus.OK) {
                localStorage.setItem("token", request.data.token);
                if (request.data.user) {
                    persistUserData(request.data.user);
                } else {
                    await getUserProfile();
                }
                router("/home");
            }
        } catch (err) {
            throw err;
        }
    };

    const updateUserProfile = async (payload) => {
        try {
            const token = localStorage.getItem("token");
            const res = await client.put("/profile", {
                token,
                ...payload
            });
            if (res.status === httpStatus.OK) {
                await getUserProfile();
                return res.data;
            }
        } catch (err) {
            throw err;
        }
    };

    const clearStoredCredentials = () => {
        clearAuthStorageKeys();
        setUserData(null);
    };

    const handleLogout = async () => {
        try {
            await client.post("/logout");
        } catch (e) {
            // Clear local credentials even if network fails
        }
        clearStoredCredentials();
        router("/auth");
    };

    const getHistoryOfUser = async () => {
        try {
            const token = localStorage.getItem("token");
            const request = await client.get("/get_all_activity", {
                params: token ? { token } : {}
            });
            return request.data;
        } catch (err) {
            throw err;
        }
    };

    const updatePreferences = async (preferences) => {
        try {
            const token = localStorage.getItem("token");
            const res = await client.put("/preferences", { token, ...preferences });
            if (res.status === httpStatus.OK) {
                await getUserProfile();
                return res.data;
            }
        } catch (err) {
            throw err;
        }
    };

    const logoutAllDevices = async () => {
        try {
            const token = localStorage.getItem("token");
            await client.post("/logout_all", { token });
        } catch (e) {
            console.warn("Logout all devices failed:", e);
        }
        clearStoredCredentials();
        router("/auth");
    };

    const deleteAccount = async () => {
        try {
            const token = localStorage.getItem("token");
            await client.post("/delete_account", { token });
        } catch (e) {
            console.warn("Delete account failed:", e);
        }
        clearStoredCredentials();
        router("/");
    };

    const sendVerificationEmail = async () => {
        const token = localStorage.getItem("token");
        const res = await client.post("/send_verification_email", { token });
        return res.data;
    };

    const addToUserHistory = async (meetingCode, duration = 0, participantCount = 1) => {
        try {
            const token = localStorage.getItem("token");
            const request = await client.post("/add_to_activity", {
                token,
                meeting_code: meetingCode,
                duration,
                participantCount
            });
            return request;
        } catch (e) {
            throw e;
        }
    };

    const deleteHistory = async (id) => {
        try {
            const token = localStorage.getItem("token");
            const request = await client.delete("/delete_activity", {
                data: {
                    id,
                    token
                }
            });
            return request;
        } catch (e) {
            throw e;
        }
    };

    const scheduleMeeting = async (payload) => {
        const token = localStorage.getItem("token");
        const res = await client.post("/schedule_meeting", { token, ...payload });
        return res.data;
    };

    const getScheduledMeetings = async () => {
        const token = localStorage.getItem("token");
        const res = await client.get("/scheduled_meetings", {
            params: token ? { token } : {}
        });
        return res.data;
    };

    const deleteScheduledMeeting = async (id) => {
        const token = localStorage.getItem("token");
        const res = await client.delete(`/scheduled_meeting/${id}`, {
            data: { id, token },
            params: token ? { token } : {}
        });
        return res.data;
    };

    const submitFeedback = async (payload) => {
        const token = localStorage.getItem("token");
        const res = await client.post("/feedback", { token, ...payload });
        return res.data;
    };

    const value = {
        userData,
        setUserData,
        getUserProfile,
        updateUserProfile,
        updatePreferences,
        addToUserHistory,
        getHistoryOfUser,
        handleRegister,
        handleLogin,
        handleGoogleAuth,
        handleLogout,
        logoutAllDevices,
        deleteAccount,
        sendVerificationEmail,
        scheduleMeeting,
        getScheduledMeetings,
        deleteScheduledMeeting,
        submitFeedback,
        deleteHistory
    };

    return (
        <AuthContext.Provider value={value}>
            {children}
        </AuthContext.Provider>
    );
};