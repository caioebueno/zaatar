"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import type { CSSProperties } from "react";
import { useRouter } from "next/navigation";
import { ApiError, deleteDriver, listDrivers } from "../../lib/api";
import type { ApiDriver } from "../../lib/api";
import { clearManagerSession, getManagerBusinessId, getManagerToken } from "../../lib/auth";
import { parsePhone } from "../../lib/phone";
import { Menu, MenuItem } from "../_components/Menu";
import { PageHeader } from "../_components/PageHeader";
import { CancelButton } from "../products/Drawer";
import { primarySaveStyle } from "../products/data";
import { DriverEditor } from "./DriverEditor";

const spinner: CSSProperties = {
  width: 18,
  height: 18,
  borderRadius: "9999px",
  boxSizing: "border-box",
  border: "2px solid rgba(255,255,255,0.15)",
  borderTopColor: "#FF5C1A",
  animation: "zspin 0.7s linear infinite",
};

const GRID = "minmax(0,1.4fr) minmax(0,1fr) 88px 96px 26px";
const HEAD: { label: string; right?: boolean }[] = [
  { label: "Driver" },
  { label: "Phone" },
  { label: "Priority", right: true },
  { label: "Status", right: true },
  { label: "" },
];

const rowMenuItemStyle: CSSProperties = { display: "flex", alignItems: "center", width: "100%", height: 30, padding: "0 8px", fontFamily: "var(--font-body)", fontSize: 12.5, color: "#F1F1F1", textAlign: "left" };

function initials(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  if (!parts.length) return "?";
  return (parts[0][0] + (parts.length > 1 ? parts[parts.length - 1][0] : "")).toUpperCase();
}

function phoneText(raw: string | null): string {
  if (!raw) return "—";
  const p = parsePhone(raw);
  if (!p) return raw;
  // `formatted` already leads with the dial code for international numbers.
  return p.dialCode && !p.formatted.startsWith("+") ? p.dialCode + " " + p.formatted : p.formatted;
}

export function DriversScreen() {
  const router = useRouter();
  const [drivers, setDrivers] = useState<ApiDriver[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const reqId = useRef(0);
  /** undefined = closed, null = creating, driver = editing. */
  const [editing, setEditing] = useState<ApiDriver | null | undefined>(undefined);
  const [deleting, setDeleting] = useState<ApiDriver | null>(null);
  const [deleteBusy, setDeleteBusy] = useState(false);
  const [deleteError, setDeleteError] = useState("");

  const load = useCallback(() => {
    const token = getManagerToken();
    const businessId = getManagerBusinessId();
    if (!token) {
      router.replace("/login");
      return;
    }
    const my = ++reqId.current;
    setLoading(true);
    setError("");
    listDrivers(token, businessId)
      .then((res) => {
        if (my !== reqId.current) return;
        setDrivers(res);
      })
      .catch((err) => {
        if (my !== reqId.current) return;
        if (err instanceof ApiError && err.status === 401) {
          clearManagerSession();
          router.replace("/login");
          return;
        }
        setError(err instanceof ApiError && err.status === 0 ? "Can't reach the server." : "Couldn't load drivers.");
      })
      .finally(() => {
        if (my === reqId.current) setLoading(false);
      });
  }, [router]);

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect
    load();
  }, [load]);

  const activeCount = drivers.filter((d) => d.active).length;

  const onSaved = (saved: ApiDriver) => {
    setEditing(undefined);
    setDrivers((prev) => {
      const next = prev.some((d) => d.id === saved.id) ? prev.map((d) => (d.id === saved.id ? saved : d)) : [...prev, saved];
      return next.sort((a, b) => a.priorityLevel - b.priorityLevel || a.createdAt.localeCompare(b.createdAt));
    });
  };

  const askDelete = (d: ApiDriver) => {
    setEditing(undefined);
    setDeleteError("");
    setDeleting(d);
  };

  const confirmDelete = () => {
    const token = getManagerToken();
    if (!token || !deleting || deleteBusy) return;
    const target = deleting;
    setDeleteBusy(true);
    setDeleteError("");
    deleteDriver(token, target.id, getManagerBusinessId())
      .then(() => {
        setDrivers((prev) => prev.filter((d) => d.id !== target.id));
        setDeleting(null);
      })
      .catch((err) => {
        if (err instanceof ApiError && err.status === 404) {
          setDrivers((prev) => prev.filter((d) => d.id !== target.id));
          setDeleting(null);
          return;
        }
        setDeleteError(err instanceof ApiError && err.status === 0 ? "Can't reach the server." : "Couldn't delete the driver.");
      })
      .finally(() => setDeleteBusy(false));
  };

  return (
    <>
      <PageHeader
        title="Drivers"
        actions={
          !loading && !error ? (
            <>
              <span style={{ fontSize: 12, color: "#75767C", fontFamily: "var(--font-mono)" }}>
                {activeCount}/{drivers.length} online
              </span>
              <button type="button" onClick={() => setEditing(null)} style={primarySaveStyle(true)}>
                Add driver
              </button>
            </>
          ) : undefined
        }
      />

      <div style={{ flex: 1, minWidth: 0, display: "flex", flexDirection: "column", overflow: "hidden" }}>
        {/* Table header */}
        <div style={{ display: "grid", gridTemplateColumns: GRID, gap: 8, alignItems: "center", padding: "0 20px", height: 38, background: "#202020", borderBottom: "1px solid rgba(255,255,255,0.07)", flexShrink: 0 }}>
          {HEAD.map((h) => (
            <div key={h.label} style={{ fontSize: 10, fontWeight: 600, color: "#75767C", textTransform: "uppercase", letterSpacing: "0.06em", textAlign: h.right ? "right" : "left", minWidth: 0 }}>{h.label}</div>
          ))}
        </div>

        <div style={{ flex: 1, overflow: "auto" }}>
          {loading && (
            <div style={{ display: "flex", alignItems: "center", justifyContent: "center", gap: 10, padding: "56px 0", color: "#9B9B9B", fontSize: 12.5 }}>
              <span style={spinner} /> Loading drivers…
            </div>
          )}

          {!loading && error && (
            <div style={{ padding: "48px 0", textAlign: "center" }}>
              <div style={{ fontSize: 12.5, color: "#F87171", marginBottom: 12 }}>{error}</div>
              <button type="button" onClick={load} style={{ height: 32, padding: "0 14px", background: "#FF5C1A", border: "none", borderRadius: 6, fontFamily: "var(--font-body)", fontSize: 12.5, fontWeight: 600, color: "#171717", cursor: "pointer" }}>Try again</button>
            </div>
          )}

          {!loading && !error && drivers.length === 0 && (
            <div style={{ padding: 40, textAlign: "center" }}>
              <div style={{ fontSize: 11.5, color: "#75767C", marginBottom: 12 }}>No drivers yet.</div>
              <button type="button" onClick={() => setEditing(null)} style={primarySaveStyle(true)}>Add driver</button>
            </div>
          )}

          {!loading && !error && drivers.map((d) => {
            const color = d.active ? "#22C55E" : "#8A8B90";
            return (
              <div key={d.id} className="zp-prow" onClick={() => setEditing(d)} style={{ display: "grid", gridTemplateColumns: GRID, gap: 8, alignItems: "center", padding: "0 20px", height: 52, borderBottom: "1px solid rgba(255,255,255,0.05)", minWidth: 0, cursor: "pointer" }}>
                <div style={{ display: "flex", alignItems: "center", gap: 11, minWidth: 0 }}>
                  <span style={{ width: 32, height: 32, flexShrink: 0, borderRadius: 8, background: "#2F2F2F", border: "1px solid rgba(255,255,255,0.07)", display: "flex", alignItems: "center", justifyContent: "center", fontFamily: "var(--font-display)", fontWeight: 700, fontSize: 12, color: "#C7C8CC" }}>{initials(d.name)}</span>
                  <span style={{ minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", fontSize: 13, color: "#F1F1F1" }}>{d.name || "Unnamed driver"}</span>
                </div>
                <div style={{ fontSize: 12.5, color: "#B4B5BA", fontFamily: "var(--font-mono)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{phoneText(d.phone)}</div>
                <div style={{ fontSize: 12.5, color: "#75767C", fontFamily: "var(--font-mono)", textAlign: "right" }}>{d.priorityLevel}</div>
                <div style={{ display: "flex", justifyContent: "flex-end" }}>
                  <span style={{ display: "inline-flex", alignItems: "center", gap: 6, padding: "3px 8px", borderRadius: 9999, background: color + "1F", color, fontSize: 11, fontWeight: 600, whiteSpace: "nowrap" }}>
                    <span style={{ width: 5, height: 5, borderRadius: 9999, background: color, flexShrink: 0 }} />
                    {d.active ? "Online" : "Offline"}
                  </span>
                </div>
                <div style={{ display: "flex", justifyContent: "flex-end" }} onClick={(e) => e.stopPropagation()}>
                  <Menu
                    align="end"
                    contentStyle={{ width: 160, padding: 5 }}
                    trigger={
                      <button type="button" className="zp-rowmenu" title="Options" aria-label={`Options for ${d.name || "driver"}`} style={{ display: "inline-flex", alignItems: "center", justifyContent: "center", width: 26, height: 26, background: "transparent", border: "none", borderRadius: 6, padding: 0, cursor: "pointer", color: "#75767C" }}>
                        <svg width="13" height="13" viewBox="0 0 13 13" fill="currentColor"><circle cx="6.5" cy="2.2" r="1.15" /><circle cx="6.5" cy="6.5" r="1.15" /><circle cx="6.5" cy="10.8" r="1.15" /></svg>
                      </button>
                    }
                  >
                    <MenuItem onSelect={() => setEditing(d)} style={rowMenuItemStyle}>Edit driver</MenuItem>
                    <div style={{ height: 1, background: "rgba(255,255,255,0.08)", margin: "4px 2px" }} />
                    <MenuItem onSelect={() => askDelete(d)} style={{ ...rowMenuItemStyle, color: "#F87171" }}>Delete driver</MenuItem>
                  </Menu>
                </div>
              </div>
            );
          })}
        </div>
      </div>

      {editing !== undefined && (
        <DriverEditor key={editing?.id ?? "new"} driver={editing} onClose={() => setEditing(undefined)} onSaved={onSaved} onDelete={askDelete} />
      )}

      {deleting && (
        <div
          className="zp-drawer-overlay"
          onClick={() => !deleteBusy && setDeleting(null)}
          style={{ position: "fixed", inset: 0, zIndex: 70, display: "flex", alignItems: "center", justifyContent: "center", padding: 16, background: "rgba(0,0,0,0.45)" }}
        >
          <div
            role="alertdialog"
            aria-modal="true"
            aria-labelledby="delete-driver-title"
            onClick={(e) => e.stopPropagation()}
            onKeyDown={(e) => e.key === "Escape" && !deleteBusy && setDeleting(null)}
            style={{ width: 380, maxWidth: "100%", background: "#202020", border: "1px solid rgba(255,255,255,0.1)", borderRadius: 10, boxShadow: "0 12px 32px rgba(0,0,0,0.4)" }}
          >
            <div style={{ padding: "18px 20px 16px" }}>
              <div id="delete-driver-title" style={{ fontFamily: "var(--font-display)", fontWeight: 700, fontSize: 15, color: "#F1F1F1", marginBottom: 8 }}>
                Delete {deleting.name || "this driver"}?
              </div>
              <div style={{ fontSize: 12.5, color: "#9B9B9B", lineHeight: 1.5 }}>
                They won&apos;t be able to sign in to the driver app. Their past deliveries stay on record but are no longer assigned to them. This can&apos;t be undone.
              </div>
              {deleteError && <div style={{ fontSize: 11.5, color: "#F87171", marginTop: 10 }}>{deleteError}</div>}
            </div>
            <div style={{ display: "flex", justifyContent: "flex-end", gap: 8, padding: "12px 20px", background: "#252525", borderTop: "1px solid rgba(255,255,255,0.1)", borderRadius: "0 0 10px 10px" }}>
              <CancelButton onClick={() => !deleteBusy && setDeleting(null)} />
              <button
                type="button"
                autoFocus
                onClick={confirmDelete}
                style={{ height: 32, padding: "0 15px", borderRadius: 6, border: "none", cursor: deleteBusy ? "default" : "pointer", fontFamily: "var(--font-body)", fontSize: 12.5, fontWeight: 600, background: "#EF4444", color: "#fff", opacity: deleteBusy ? 0.6 : 1 }}
              >
                {deleteBusy ? "Deleting…" : "Delete driver"}
              </button>
            </div>
          </div>
        </div>
      )}
    </>
  );
}
