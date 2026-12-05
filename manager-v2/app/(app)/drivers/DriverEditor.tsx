"use client";

import { useState } from "react";
import { ApiError, createDriver, updateDriver } from "../../lib/api";
import type { ApiDriver } from "../../lib/api";
import { getManagerBusinessId, getManagerToken } from "../../lib/auth";
import { formatPhone } from "../../lib/phone";
import { CancelButton, Drawer, fieldLabelStyle, inputStyle } from "../products/Drawer";
import { primarySaveStyle } from "../products/data";

const hintStyle = { fontSize: 11, color: "#75767C", marginTop: 5 } as const;

/**
 * Digits the API will store. A bare 10-digit number is a US local number, so it
 * gets the +1 the driver app's OTP login needs.
 */
export function normalizeDriverPhone(raw: string): string {
  const digits = raw.replace(/\D/g, "");
  return !raw.trim().startsWith("+") && digits.length === 10 ? "1" + digits : digits;
}

function errorMessage(err: unknown): string {
  if (!(err instanceof ApiError)) return "Couldn't save the driver.";
  if (err.status === 0) return "Can't reach the server.";
  if (err.status === 409) return "Another driver already uses this phone.";
  if (err.status === 400 && err.field === "name") return "Enter a name (up to 120 characters).";
  if (err.status === 400 && err.field === "phone") return "Enter a valid phone number.";
  if (err.status === 400 && err.field === "priorityLevel") return "Priority must be a whole number, 0 or more.";
  if (err.status === 404) return "This driver no longer exists.";
  return "Couldn't save the driver.";
}

/** Create (driver = null) or edit a driver. Calls onSaved with the API's copy. */
export function DriverEditor({
  driver,
  onClose,
  onSaved,
  onDelete,
}: {
  driver: ApiDriver | null;
  onClose: () => void;
  onSaved: (driver: ApiDriver) => void;
  onDelete?: (driver: ApiDriver) => void;
}) {
  const [name, setName] = useState(driver?.name ?? "");
  const [phone, setPhone] = useState(driver?.phone ? formatPhone(driver.phone) : "");
  const [priority, setPriority] = useState(driver ? String(driver.priorityLevel) : "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  const phoneDigits = normalizeDriverPhone(phone);
  const priorityValid = priority.trim() === "" ? !driver : /^\d+$/.test(priority.trim());
  const canSave = name.trim().length > 0 && phoneDigits.length >= 8 && phoneDigits.length <= 20 && priorityValid;

  const save = () => {
    const token = getManagerToken();
    if (!token || !canSave || busy) return;
    const body = {
      name: name.trim(),
      phone: phoneDigits,
      ...(priority.trim() !== "" ? { priorityLevel: Number(priority.trim()) } : {}),
    };
    setBusy(true);
    setError("");
    const req = driver
      ? updateDriver(token, driver.id, body, getManagerBusinessId())
      : createDriver(token, body, getManagerBusinessId());
    req
      .then(onSaved)
      .catch((err) => setError(errorMessage(err)))
      .finally(() => setBusy(false));
  };

  return (
    <Drawer
      width={420}
      title={driver ? "Edit driver" : "New driver"}
      onClose={onClose}
      footer={
        <>
          {driver && onDelete && (
            <button
              type="button"
              onClick={() => onDelete(driver)}
              style={{ marginRight: "auto", height: 32, padding: "0 12px", background: "transparent", border: "none", borderRadius: 6, cursor: "pointer", fontFamily: "var(--font-body)", fontSize: 12.5, color: "#F87171" }}
            >
              Delete driver
            </button>
          )}
          {error && <span style={{ flex: 1, minWidth: 0, alignSelf: "center", fontSize: 11.5, color: "#F87171" }}>{error}</span>}
          <CancelButton onClick={onClose} />
          <button type="button" onClick={save} style={{ ...primarySaveStyle(canSave && !busy), cursor: canSave && !busy ? "pointer" : "default" }}>
            {busy ? "Saving…" : driver ? "Save changes" : "Create driver"}
          </button>
        </>
      }
    >
      <form
        onSubmit={(e) => {
          e.preventDefault();
          save();
        }}
        style={{ display: "flex", flexDirection: "column", gap: 16 }}
      >
        <label>
          <div style={fieldLabelStyle}>Name</div>
          <input autoFocus value={name} onChange={(e) => setName(e.target.value)} maxLength={120} style={inputStyle} />
        </label>
        <label>
          <div style={fieldLabelStyle}>Phone</div>
          <input
            value={phone}
            onChange={(e) => setPhone(e.target.value)}
            inputMode="tel"
            autoComplete="off"
            placeholder="+1 (407) 555-0100"
            style={{ ...inputStyle, fontFamily: "var(--font-mono)" }}
          />
          <div style={hintStyle}>Include the country code. The driver signs in to the app with this number.</div>
        </label>
        <label>
          <div style={fieldLabelStyle}>Priority</div>
          <input
            value={priority}
            onChange={(e) => setPriority(e.target.value)}
            inputMode="numeric"
            placeholder={driver ? undefined : "Next in line"}
            style={{ ...inputStyle, width: 120, fontFamily: "var(--font-mono)" }}
          />
          <div style={hintStyle}>Lower numbers get offered deliveries first.</div>
        </label>
        <button type="submit" hidden />
      </form>
    </Drawer>
  );
}
