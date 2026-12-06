import { useEffect } from "react";
import { useNavigate } from "react-router-dom";

const withAuth = (WrappedComponent) => {
    const AuthComponent = (props) => {
        const router = useNavigate();
        const hasToken = Boolean(localStorage.getItem("token"));

        useEffect(() => {
            if (!hasToken) {
                router("/auth", { replace: true });
            }
        }, [hasToken, router]);

        if (!hasToken) {
            return null;
        }

        return <WrappedComponent {...props} />;
    };

    return AuthComponent;
};

export default withAuth;