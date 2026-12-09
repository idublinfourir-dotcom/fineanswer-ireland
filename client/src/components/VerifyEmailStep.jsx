import { useState } from "react";
import { API_BASE_URL } from "../config/api";

// Asks for the 6-digit code emailed after sign-up, or after a password login
// on an account that hasn't been verified yet. The server needs the password
// too, so the code alone can't activate an account.
export default function VerifyEmailStep({ email, password, intro, buttonClass, onVerified }) {
  const [code, setCode] = useState("");
  const [message, setMessage] = useState(intro ? { type: "success", text: intro } : null);
  const [loading, setLoading] = useState(false);

  const post = (path, body) =>
    fetch(`${API_BASE_URL}${path}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });

  const handleSubmit = async (e) => {
    e.preventDefault();
    setLoading(true);
    setMessage(null);
    try {
      const res = await post("/auth/verify-email", { email, password, otp: code });
      const result = await res.json();
      if (!res.ok) throw new Error(result.message || "Verification failed");
      await onVerified(result);
    } catch (err) {
      setMessage({ type: "error", text: err.message || "Verification failed. Please try again." });
    } finally {
      setLoading(false);
    }
  };

  // Logging in again with the right password sends a new code (at most one a minute).
  const sendNewCode = async () => {
    setMessage(null);
    try {
      const res = await post("/auth/login", { email, password });
      const result = await res.json();
      setMessage(
        res.status === 403
          ? { type: "success", text: "If a minute has passed since the last one, a new code is on its way." }
          : { type: "error", text: result.message || "Couldn't send a new code." },
      );
    } catch {
      setMessage({ type: "error", text: "Couldn't send a new code. Please try again." });
    }
  };

  return (
    <form onSubmit={handleSubmit} autoComplete="off">
      <p>
        We emailed a 6-digit code to <strong>{email}</strong>.
      </p>
      <div className="input-group">
        <input
          type="text"
          inputMode="numeric"
          autoComplete="one-time-code"
          placeholder="6-digit code"
          aria-label="Verification code"
          value={code}
          onChange={(e) => setCode(e.target.value.replace(/\D/g, "").slice(0, 6))}
          required
        />
      </div>
      <button type="submit" className={buttonClass} disabled={loading || code.length !== 6}>
        {loading ? "Checking..." : "Verify email"}
      </button>
      <p>
        <button
          type="button"
          onClick={sendNewCode}
          style={{ background: "none", border: "none", padding: 0, color: "inherit", textDecoration: "underline", cursor: "pointer" }}
        >
          Send a new code
        </button>
      </p>
      {message && (
        <p className={`message ${message.type === "success" ? "success-msg" : "error-msg"}`}>{message.text}</p>
      )}
    </form>
  );
}
