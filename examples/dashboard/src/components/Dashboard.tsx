// SPDX-License-Identifier: Apache-2.0
"use client";

/**
 * Dashboard — employer/employee stream viewer.
 *
 * Implements:
 *   #632 – transaction result toasts + 60 s polling timeout
 *   #633 – live per-second claimable countdown
 *   #634 – stream detail drawer
 *   #635 – CSV export of employer streams
 */

import { useCallback, useEffect, useRef, useState } from "react";
import {
  burnRate,
  ensureConnected,
  formatAmount,
  getMinDeposit,
  getPaused,
  loadEmployeeStreams,
  loadEmployerStreams,
  PollTimeoutError,
  shortAddr,
  STREAM_CONTRACT_ID,
  TxFailedError,
  withdraw,
  withdrawAll,
  type StreamRow,
} from "@/lib/stellar";
import { NETWORK } from "@/lib/network";
import { useToast } from "@/hooks/useToast";
import { useClaimableTicker } from "@/hooks/useClaimableTicker";
import { ToastList } from "./ToastList";
import { StreamDrawer } from "./StreamDrawer";
import { csvFilename, exportStreams, streamsToCsv, downloadBlob } from "@/lib/exportCsv";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------
type Tab = "employer" | "employee";

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------
const STORAGE_KEY = "paystream.session";

const FOCUSABLE_SELECTOR =
  'a[href], button:not([disabled]), textarea:not([disabled]), input:not([disabled]), select:not([disabled]), [tabindex]:not([tabindex="-1"])';

// ---------------------------------------------------------------------------
// useFocusTrap — exported so StreamDrawer can import it without a cycle
// ---------------------------------------------------------------------------
export function useFocusTrap(
  containerRef: React.RefObject<HTMLElement | null>,
  active: boolean,
) {
  useEffect(() => {
    if (!active) return;
    const container = containerRef.current;
    if (!container) return;

    const previouslyFocused = document.activeElement as HTMLElement | null;

    const getFocusable = () =>
      Array.from(container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)).filter(
        (el) => el.offsetParent !== null || el === document.activeElement,
      );

    const focusables = getFocusable();
    (focusables[0] ?? container).focus();

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Tab") return;
      const items = getFocusable();
      if (items.length === 0) {
        event.preventDefault();
        container.focus();
        return;
      }
      const first = items[0];
      const last = items[items.length - 1];
      const current = document.activeElement as HTMLElement | null;

      if (event.shiftKey) {
        if (current === first || !container.contains(current)) {
          event.preventDefault();
          last.focus();
        }
      } else if (current === last || !container.contains(current)) {
        event.preventDefault();
        first.focus();
      }
    };

    container.addEventListener("keydown", onKeyDown);
    return () => {
      container.removeEventListener("keydown", onKeyDown);
      if (previouslyFocused && typeof previouslyFocused.focus === "function") {
        previouslyFocused.focus();
      }
    };
  }, [containerRef, active]);
}

// ---------------------------------------------------------------------------
// Session persistence helpers
// ---------------------------------------------------------------------------
type PersistedSession = { address: string; tab: Tab };

function readPersistedSession(): PersistedSession | null {
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<PersistedSession>;
    if (typeof parsed.address !== "string" || !parsed.address) return null;
    const tab: Tab = parsed.tab === "employee" ? "employee" : "employer";
    return { address: parsed.address, tab };
  } catch {
    return null;
  }
}

function writePersistedSession(session: PersistedSession) {
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(session));
  } catch {
    /* ignore */
  }
}

function clearPersistedSession() {
  try {
    window.localStorage.removeItem(STORAGE_KEY);
  } catch {
    /* ignore */
  }
}

// ---------------------------------------------------------------------------
// formatRate helper
// ---------------------------------------------------------------------------
function formatRate(ratePerSecond: bigint): string {
  return `${formatAmount(ratePerSecond)}/s`;
}

// ---------------------------------------------------------------------------
// Stat card
// ---------------------------------------------------------------------------
function Stat({ label, value }: { label: string; value: string }) {
  return (
    <div className="card">
      <div className="label">{label}</div>
      <div className="value">{value}</div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// StreamTable
// ---------------------------------------------------------------------------
function StreamTable({
  tab,
  streams,
  busyId,
  selectedId,
  liveClaimable,
  onSelect,
  onWithdraw,
}: {
  tab: Tab;
  streams: StreamRow[];
  busyId: string | null;
  selectedId: string | null;
  /** Live per-second claimable map from useClaimableTicker */
  liveClaimable: Map<string, bigint>;
  onSelect: (id: string) => void;
  onWithdraw: (id: bigint) => void;
}) {
  return (
    <div className="table-wrap">
      <table>
        <thead>
          <tr>
            <th>ID</th>
            <th>{tab === "employer" ? "Employee" : "Employer"}</th>
            <th>Status</th>
            <th>Claimable</th>
            <th>Rate</th>
            {tab === "employee" && <th />}
          </tr>
        </thead>
        <tbody>
          {streams.map((s) => {
            const displayClaimable =
              s.status_label === "Active"
                ? (liveClaimable.get(s.id.toString()) ?? s.claimable)
                : s.claimable;
            return (
              <tr
                key={s.id.toString()}
                tabIndex={0}
                onClick={() => onSelect(s.id.toString())}
                onKeyDown={(e) => {
                  if (e.key === "Enter" || e.key === " ") onSelect(s.id.toString());
                }}
                style={{
                  cursor: "pointer",
                  background:
                    selectedId === s.id.toString() ? "rgba(0,0,0,0.05)" : undefined,
                }}
                aria-selected={selectedId === s.id.toString()}
              >
                <td data-label="ID">{s.id.toString()}</td>
                <td data-label={tab === "employer" ? "Employee" : "Employer"}>
                  <code>{shortAddr(tab === "employer" ? s.employee : s.employer)}</code>
                </td>
                <td data-label="Status">
                  <span className={`pill ${s.status_label}`}>{s.status_label}</span>
                </td>
                <td data-label="Claimable">{formatAmount(displayClaimable)}</td>
                <td data-label="Rate">
                  {s.status_label === "Active" ? formatRate(s.rate_per_second) : "—"}
                </td>
                {tab === "employee" && (
                  <td data-label="Actions" style={{ textAlign: "right" }}>
                    <button
                      onClick={(e) => {
                        e.stopPropagation();
                        onWithdraw(s.id);
                      }}
                      disabled={
                        s.status_label !== "Active" ||
                        displayClaimable <= 0n ||
                        busyId !== null
                      }
                    >
                      {busyId === s.id.toString() ? "…" : "Withdraw"}
                    </button>
                  </td>
                )}
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Dashboard (default export)
// ---------------------------------------------------------------------------
export default function Dashboard() {
  const [address, setAddress] = useState("");
  const [tab, setTab] = useState<Tab>("employer");
  const [employerStreams, setEmployerStreams] = useState<StreamRow[]>([]);
  const [employeeStreams, setEmployeeStreams] = useState<StreamRow[]>([]);
  const [loading, setLoading] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [error, setError] = useState("");
  const [minDeposit, setMinDeposit] = useState<bigint | null>(null);
  const [paused, setPaused] = useState<boolean | null>(null);
  const [deposit, setDeposit] = useState("");
  const [creating, setCreating] = useState(false);
  /** Stream id string selected for the detail drawer (#634). */
  const [drawerStreamId, setDrawerStreamId] = useState<string | null>(null);
  /** Warning message shown when CSV export may be incomplete (#635). */
  const [exportWarning, setExportWarning] = useState<string | null>(null);

  // Toast system (#632)
  const { toasts, pushSuccess, pushError, pushPending, resolvePending, dismiss, explorerHref } =
    useToast();

  // Live claimable ticker — runs for whatever streams are currently shown (#633)
  const allStreams = [...employerStreams, ...employeeStreams];
  const liveClaimable = useClaimableTicker(allStreams);

  // Restore persisted session
  useEffect(() => {
    const session = readPersistedSession();
    if (session) {
      setAddress(session.address);
      setTab(session.tab);
      void refresh(session.address);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const refresh = useCallback(async (addr: string) => {
    setLoading(true);
    setError("");
    try {
      const [emp, epi] = await Promise.all([
        loadEmployerStreams(addr),
        loadEmployeeStreams(addr),
      ]);
      setEmployerStreams(emp);
      setEmployeeStreams(epi);
    } catch (e) {
      setError(String((e as Error).message ?? e));
    } finally {
      setLoading(false);
    }
  }, []);

  const connect = async () => {
    try {
      const addr = await ensureConnected();
      setAddress(addr);
      writePersistedSession({ address: addr, tab });
      await refresh(addr);
    } catch (e) {
      setError(String((e as Error).message ?? e));
    }
  };

  useEffect(() => {
    if (!STREAM_CONTRACT_ID) {
      setError(
        "NEXT_PUBLIC_STREAM_CONTRACT_ID is not set — copy .env.example to .env.local.",
      );
      return;
    }
    let cancelled = false;
    (async () => {
      try {
        const [min, isPaused] = await Promise.all([
          getMinDeposit(address || "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF"),
          getPaused(address || "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF"),
        ]);
        if (!cancelled) {
          setMinDeposit(min);
          setPaused(isPaused);
        }
      } catch (e) {
        if (!cancelled) setError(String((e as Error).message ?? e));
      }
    })();
    return () => {
      cancelled = true;
    };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const depositAmount = (() => {
    try {
      return deposit.trim() === "" ? null : BigInt(deposit.trim());
    } catch {
      return null;
    }
  })();

  const depositTooLow =
    minDeposit !== null && (depositAmount === null || depositAmount < minDeposit);

  const createDisabled = creating || paused === true || paused === null;

  // ---------------------------------------------------------------------------
  // Transaction helpers (#632 – toast on success/failure, bounded polling)
  // ---------------------------------------------------------------------------

  /** Handle a PollTimeoutError or TxFailedError with the right toast. */
  function handleTxError(toastId: string, e: unknown) {
    if (e instanceof PollTimeoutError) {
      resolvePending(
        toastId,
        "error",
        `Transaction still pending after 60 s — check the explorer.`,
        e.txHash,
      );
    } else if (e instanceof TxFailedError) {
      resolvePending(toastId, "error", `Transaction failed`, e.txHash);
    } else {
      resolvePending(toastId, "error", String((e as Error).message ?? e));
    }
  }

  const doWithdraw = async (streamId: bigint) => {
    setBusyId(streamId.toString());
    setError("");
    const toastId = pushPending(`Withdrawing stream ${streamId}…`);
    try {
      await withdraw(address, streamId);
      resolvePending(toastId, "success", `Withdrawal complete — stream ${streamId}`);
      await refresh(address);
    } catch (e) {
      handleTxError(toastId, e);
      setError(String((e as Error).message ?? e));
    } finally {
      setBusyId(null);
    }
  };

  const doWithdrawAll = async () => {
    setBusyId("all");
    setError("");
    const toastId = pushPending("Withdrawing all eligible streams…");
    try {
      await withdrawAll(address);
      resolvePending(toastId, "success", "Withdraw all complete");
      await refresh(address);
    } catch (e) {
      handleTxError(toastId, e);
      setError(String((e as Error).message ?? e));
    } finally {
      setBusyId(null);
    }
  };

  const doCreate = async () => {
    if (depositAmount === null) return;
    setCreating(true);
    setError("");
    try {
      const [min, isPaused] = await Promise.all([
        getMinDeposit(address),
        getPaused(address),
      ]);
      setMinDeposit(min);
      setPaused(isPaused);
      if (isPaused) {
        setError("Contract is paused — new streams cannot be created right now.");
        return;
      }
      if (depositAmount < min) {
        setError(`Deposit is below the minimum of ${formatAmount(min)}.`);
        return;
      }
      await refresh(address);
    } catch (e) {
      setError(String((e as Error).message ?? e));
    } finally {
      setCreating(false);
    }
  };

  // ---------------------------------------------------------------------------
  // CSV export (#635)
  // ---------------------------------------------------------------------------
  const doExportCsv = () => {
    setExportWarning(null);
    const warning = exportStreams(employerStreams, address);
    if (warning) setExportWarning(warning);
  };

  // ---------------------------------------------------------------------------
  // Drawer stream lookup (#634)
  // ---------------------------------------------------------------------------
  const drawerStream =
    drawerStreamId !== null
      ? (allStreams.find((s) => s.id.toString() === drawerStreamId) ?? null)
      : null;

  const streams = tab === "employer" ? employerStreams : employeeStreams;
  const totalClaimable = streams
    .filter((s) => s.status_label === "Active")
    .reduce((sum, s) => sum + (liveClaimable.get(s.id.toString()) ?? s.claimable), 0n);

  const lowBalanceStreams = employerStreams.filter(
    (s) => s.status_label === "Active" && s.remaining < s.low_balance_threshold,
  );

  return (
    <>
      {/* Toast overlay (#632) */}
      <ToastList toasts={toasts} onDismiss={dismiss} explorerHref={explorerHref} />

      {/* Stream detail drawer (#634) */}
      <StreamDrawer
        stream={drawerStream}
        busyId={busyId}
        onClose={() => setDrawerStreamId(null)}
        onWithdraw={(id) => {
          setDrawerStreamId(null);
          void doWithdraw(id);
        }}
      />

      <main id="main-content">
        <a href="#main-content" className="skip-link">
          Skip to content
        </a>
        <header>
          <div>
            <h1>PayStream Dashboard</h1>
            <div className="muted">
              Contract{" "}
              <code>
                {STREAM_CONTRACT_ID ? shortAddr(STREAM_CONTRACT_ID) : "(unset)"}
              </code>{" "}
              · {NETWORK}
            </div>
          </div>
          <div style={{ display: "flex", gap: 8 }}>
            {address && (
              <button
                className="secondary"
                onClick={() => refresh(address)}
                disabled={loading}
              >
                {loading ? "Refreshing…" : "Refresh"}
              </button>
            )}
            <button onClick={connect} disabled={loading}>
              {address ? shortAddr(address) : "Connect wallet"}
            </button>
          </div>
        </header>

        {error && <div className="error">{error}</div>}
        {exportWarning && (
          <div className="notice" style={{ marginBottom: 16 }}>
            {exportWarning}
          </div>
        )}

        {paused === true && (
          <div className="notice">
            The contract is currently paused — new streams cannot be created.
          </div>
        )}

        {lowBalanceStreams.length > 0 && (
          <div className="low-balance-banner">
            <div className="banner-body">
              Low balance on {lowBalanceStreams.length} stream
              {lowBalanceStreams.length !== 1 ? "s" : ""}:
              <ul>
                {lowBalanceStreams.map((s) => (
                  <li key={s.id.toString()}>
                    Stream {s.id.toString()} — {formatAmount(s.remaining)} remaining
                  </li>
                ))}
              </ul>
            </div>
          </div>
        )}

        {STREAM_CONTRACT_ID && (
          <div className="card" style={{ marginBottom: 16 }}>
            <div className="label">Create stream</div>
            <div
              style={{ display: "flex", gap: 8, alignItems: "center", marginTop: 8 }}
            >
              <input
                type="text"
                inputMode="numeric"
                placeholder="Deposit amount"
                value={deposit}
                onChange={(e) => setDeposit(e.target.value)}
                disabled={creating}
              />
              <button onClick={doCreate} disabled={createDisabled || depositTooLow}>
                {creating ? "Creating…" : "Create stream"}
              </button>
            </div>
            {minDeposit !== null && (
              <div className="muted" style={{ marginTop: 8 }}>
                Minimum deposit: {formatAmount(minDeposit)}
              </div>
            )}
            {depositTooLow && deposit.trim() !== "" && (
              <div className="muted" style={{ marginTop: 4 }}>
                Deposit must be at least{" "}
                {minDeposit !== null ? formatAmount(minDeposit) : "the minimum"}.
              </div>
            )}
          </div>
        )}

        {!address ? (
          <div className="notice">Connect your wallet to view streams.</div>
        ) : (
          <>
            <div className="tabs">
              <button
                className={tab === "employer" ? "active" : ""}
                onClick={() => {
                  setTab("employer");
                  writePersistedSession({ address, tab: "employer" });
                }}
              >
                Employer ({employerStreams.length})
              </button>
              <button
                className={tab === "employee" ? "active" : ""}
                onClick={() => {
                  setTab("employee");
                  writePersistedSession({ address, tab: "employee" });
                }}
              >
                Employee ({employeeStreams.length})
              </button>
            </div>

            {tab === "employer" ? (
              <div className="cards">
                <Stat label="Streams" value={String(employerStreams.length)} />
                <Stat
                  label="Burn rate"
                  value={formatRate(burnRate(employerStreams))}
                />
                <Stat label="Total claimable" value={formatAmount(totalClaimable)} />
                <Stat
                  label="Total remaining"
                  value={formatAmount(
                    employerStreams.reduce((s, x) => s + x.remaining, 0n),
                  )}
                />
              </div>
            ) : (
              <div className="cards">
                <Stat label="Streams" value={String(employeeStreams.length)} />
                <Stat label="Claimable now" value={formatAmount(totalClaimable)} />
              </div>
            )}

            {/* Employer actions bar: CSV export (#635) */}
            {tab === "employer" && employerStreams.length > 0 && (
              <div style={{ display: "flex", justifyContent: "flex-end", marginBottom: 12 }}>
                <button className="secondary" onClick={doExportCsv}>
                  Export CSV
                </button>
              </div>
            )}

            {tab === "employee" && totalClaimable > 0n && (
              <p>
                <button onClick={doWithdrawAll} disabled={busyId !== null}>
                  {busyId === "all" ? "Withdrawing…" : "Withdraw all"}
                </button>
              </p>
            )}

            {streams.length === 0 ? (
              <div className="notice">
                No {tab === "employer" ? "employer" : "employee"} streams found.
              </div>
            ) : (
              <StreamTable
                tab={tab}
                streams={streams}
                busyId={busyId}
                selectedId={drawerStreamId}
                liveClaimable={liveClaimable}
                onSelect={(id) => setDrawerStreamId(id)}
                onWithdraw={doWithdraw}
              />
            )}
          </>
        )}
      </main>
    </>
  );
}
