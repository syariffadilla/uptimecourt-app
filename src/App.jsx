import React, { useEffect, useState, useCallback, useMemo } from "react";
import {
  DEFAULT_CONTRACT_ADDRESS,
  EXPLORER_BASE,
  connectBrowserWallet,
  executeWriteWithLifecycle,
  fundStudionetAddress,
  getOrCreateSessionAccount,
  readContractView,
} from "./genlayerClient";

const SHORT = (a) => (a ? `${a.slice(0, 6)}...${a.slice(-4)}` : "—");

const OUTCOME_TIERS = [
  { key: "no_breach", label: "No Breach", pct: 0 },
  { key: "scheduled_maintenance", label: "Scheduled", pct: 0 },
  { key: "minor_breach", label: "Minor", pct: 25 },
  { key: "major_breach", label: "Major", pct: 50 },
  { key: "critical_breach", label: "Critical", pct: 100 },
];

function checkHostMatch(baseUrl, incidentUrl) {
  try {
    const base = new URL(baseUrl);
    const inc = new URL(incidentUrl);
    if (inc.protocol !== "https:") return { ok: false, msg: "Incident URL must use https://" };
    const bh = base.hostname.toLowerCase();
    const ih = inc.hostname.toLowerCase();
    const ok = ih === bh || ih.endsWith("." + bh);
    return ok
      ? { ok: true, msg: `Domain matches pinned host (${bh})` }
      : { ok: false, msg: `Host mismatch: got ${ih}, expected ${bh}` };
  } catch {
    return { ok: false, msg: "Enter a valid https:// URL" };
  }
}

export default function App() {
  const [contractAddress, setContractAddress] = useState(DEFAULT_CONTRACT_ADDRESS);
  const [walletMode, setWalletMode] = useState("none");
  const [walletAddress, setWalletAddress] = useState("");
  const [sessionRole, setSessionRole] = useState("client");
  const [sessionAccount, setSessionAccount] = useState(null);

  const [stats, setStats] = useState({ total_agreements: 0, total_claims: 0, total_breaches_confirmed: 0 });
  const [agreements, setAgreements] = useState([]);
  const [claims, setClaims] = useState([]);
  const [loading, setLoading] = useState(false);

  // Right pane mode: "inspect" | "new-sla"
  const [mode, setMode] = useState("inspect");
  const [selectedAgreementId, setSelectedAgreementId] = useState(1);
  const [txNotice, setTxNotice] = useState(null);
  const [invoiceUsd, setInvoiceUsd] = useState(2000);

  // New SLA form
  const [providerAddr, setProviderAddr] = useState("");
  const [serviceName, setServiceName] = useState("GitHub API");
  const [statusBaseUrl, setStatusBaseUrl] = useState("https://www.githubstatus.com");
  const [slaTerms, setSlaTerms] = useState(
    "Unplanned outages lasting over 15 minutes qualify for a service credit. Scheduled maintenance is excluded."
  );
  const [maxRebateBps, setMaxRebateBps] = useState(2000);
  const [minOutageMinutes, setMinOutageMinutes] = useState(15);

  // New claim form (for selected agreement)
  const [incidentUrl, setIncidentUrl] = useState("https://www.githubstatus.com/history");
  const [clientSummary, setClientSummary] = useState("API requests degraded beyond 15-minute SLA threshold.");

  const activeAddress = walletMode === "browser" ? walletAddress : sessionAccount?.address || "";

  const loadLedger = useCallback(async () => {
    if (!contractAddress || !contractAddress.startsWith("0x")) return;
    setLoading(true);
    try {
      const s = await readContractView(contractAddress, "get_stats", []);
      const agCount = Number(s?.total_agreements || 0);
      const clCount = Number(s?.total_claims || 0);
      setStats({
        total_agreements: agCount,
        total_claims: clCount,
        total_breaches_confirmed: Number(s?.total_breaches_confirmed || 0),
      });

      const agList = [];
      for (let i = Math.min(agCount, 20); i >= 1; i--) {
        try {
          agList.push(await readContractView(contractAddress, "get_agreement", [i]));
        } catch {
          // ignore
        }
      }
      setAgreements(agList);

      const clList = [];
      for (let i = Math.min(clCount, 20); i >= 1; i--) {
        try {
          clList.push(await readContractView(contractAddress, "get_claim", [i]));
        } catch {
          // ignore
        }
      }
      setClaims(clList);
      if (agList.length > 0 && !agList.some((a) => Number(a.id) === Number(selectedAgreementId))) {
        setSelectedAgreementId(agList[0].id);
      }
    } catch (err) {
      setTxNotice({ kind: "err", text: `RPC read failed: ${err.message}` });
    } finally {
      setLoading(false);
    }
  }, [contractAddress, selectedAgreementId]);

  useEffect(() => {
    loadLedger();
  }, [loadLedger]);

  const selectedAgreement = useMemo(
    () => agreements.find((a) => Number(a.id) === Number(selectedAgreementId)) || null,
    [agreements, selectedAgreementId]
  );

  const agreementClaims = useMemo(
    () => claims.filter((c) => Number(c.agreement_id) === Number(selectedAgreementId)),
    [claims, selectedAgreementId]
  );

  const hostCheck = useMemo(() => {
    if (!selectedAgreement) return null;
    return checkHostMatch(selectedAgreement.status_base_url, incidentUrl);
  }, [selectedAgreement, incidentUrl]);

  const handleBrowserWallet = async () => {
    try {
      const addr = await connectBrowserWallet();
      setWalletMode("browser");
      setWalletAddress(addr);
      setTxNotice({ kind: "ok", text: `Connected ${addr} on GenLayer Studio (chain 61999).` });
    } catch (err) {
      setTxNotice({ kind: "err", text: err.message });
    }
  };

  const handleSessionWallet = async (role) => {
    const acc = getOrCreateSessionAccount(role);
    const peer = getOrCreateSessionAccount(role === "client" ? "provider" : "client");
    setSessionRole(role);
    setSessionAccount(acc);
    setWalletMode("session");
    if (role === "client" && !providerAddr) setProviderAddr(peer.address);
    setTxNotice({ kind: "info", text: `Funding ${role} session wallet ${SHORT(acc.address)} on Studionet...` });
    try {
      await fundStudionetAddress(acc.address);
    } catch {
      // ignore if already funded
    }
    setTxNotice({ kind: "ok", text: `Active ${role} session wallet: ${acc.address}` });
  };

  const runWrite = async (fn, args) => {
    try {
      await executeWriteWithLifecycle({
        contractAddress,
        walletMode,
        walletAddress,
        sessionAccount,
        functionName: fn,
        args,
        onStage: (stage, message, txHash) => {
          setTxNotice({
            kind: stage === "finalized" ? "ok" : "info",
            stage,
            text: message,
            txHash,
          });
        },
      });
      await loadLedger();
    } catch (err) {
      setTxNotice({ kind: "err", text: err?.shortMessage || err?.message || String(err) });
    }
  };

  const statusTag = (st) => {
    if (st === "ACTIVE" || st === "APPROVED") return <span className="tag green">{st}</span>;
    if (st === "DRAFT" || st === "PENDING") return <span className="tag amber">{st}</span>;
    return <span className="tag red">{st}</span>;
  };

  return (
    <>
      <header className="topbar">
        <div className="topbar-inner">
          <div className="brand">
            <img src="./logo.jpg" alt="UptimeCourt" />
            <div>
              <div className="brand-title">UptimeCourt</div>
              <div className="brand-sub">SLA outage docket on GenLayer Studio</div>
            </div>
          </div>
          <div className="toolbar">
            {activeAddress && (
              <span className="tag mono">
                {walletMode === "browser" ? "Wallet" : sessionRole}: {SHORT(activeAddress)}
              </span>
            )}
            <button className="btn btn-ink" onClick={handleBrowserWallet}>
              Connect Wallet
            </button>
            <button className="btn" onClick={() => handleSessionWallet("client")}>
              Client Test Key
            </button>
            <button className="btn" onClick={() => handleSessionWallet("provider")}>
              Provider Test Key
            </button>
          </div>
        </div>
      </header>

      <main className="page">
        <div className="subbar">
          <div className="subbar-left">
            <span style={{ color: "var(--ink-3)", fontWeight: 600 }}>Contract</span>
            <input value={contractAddress} onChange={(e) => setContractAddress(e.target.value.trim())} />
          </div>
          <div style={{ display: "flex", gap: 8 }}>
            <button className="btn btn-xs" onClick={loadLedger} disabled={loading}>
              {loading ? "Loading..." : "Reload"}
            </button>
            <a className="btn btn-xs" href={`${EXPLORER_BASE}/address/${contractAddress}`} target="_blank" rel="noreferrer">
              Studio Explorer ↗
            </a>
          </div>
        </div>

        <div className="metric-strip">
          <div className="metric-item">
            <span className="metric-num">{stats.total_agreements}</span>
            <span className="metric-lbl">Agreements</span>
          </div>
          <div className="metric-item">
            <span className="metric-num">{stats.total_claims}</span>
            <span className="metric-lbl">Claims filed</span>
          </div>
          <div className="metric-item">
            <span className="metric-num" style={{ color: "var(--green)" }}>{stats.total_breaches_confirmed}</span>
            <span className="metric-lbl">Breaches confirmed</span>
          </div>
          <div className="metric-item" style={{ marginLeft: "auto" }}>
            <span className="metric-lbl mono">strict_eq(outcome) → deterministic rebate bps</span>
          </div>
        </div>

        {txNotice && (
          <div className={`tx-notice ${txNotice.kind === "err" ? "err" : txNotice.kind === "ok" ? "ok" : ""}`}>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 12 }}>
              <span>{txNotice.text}</span>
              <button className="btn btn-xs" onClick={() => setTxNotice(null)}>
                Close
              </button>
            </div>
            {txNotice.txHash && (
              <div className="mono" style={{ fontSize: 12, marginTop: 6 }}>
                tx:{" "}
                <a href={`${EXPLORER_BASE}/tx/${txNotice.txHash}`} target="_blank" rel="noreferrer">
                  {txNotice.txHash} ↗
                </a>
              </div>
            )}
          </div>
        )}

        <div className="workspace">
          {/* Left rail: Agreement Docket */}
          <aside className="panel">
            <div className="panel-head">
              <h2>SLA Agreements ({agreements.length})</h2>
              <button
                className="btn btn-ink btn-xs"
                onClick={() => setMode(mode === "new-sla" ? "inspect" : "new-sla")}
              >
                {mode === "new-sla" ? "Back" : "+ New SLA"}
              </button>
            </div>
            {agreements.length === 0 ? (
              <div className="panel-body" style={{ fontSize: 13, color: "var(--ink-3)" }}>
                No SLA agreements on this contract yet.
              </div>
            ) : (
              agreements.map((ag) => (
                <div
                  key={ag.id}
                  className={`list-item ${mode === "inspect" && Number(selectedAgreementId) === Number(ag.id) ? "selected" : ""}`}
                  onClick={() => {
                    setSelectedAgreementId(ag.id);
                    setIncidentUrl(`${ag.status_base_url.replace(/\/$/, "")}/history`);
                    setMode("inspect");
                  }}
                >
                  <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8 }}>
                    <strong style={{ fontSize: 14 }}>
                      #{ag.id} {ag.service_name}
                    </strong>
                    {statusTag(ag.status)}
                  </div>
                  <div className="mono" style={{ fontSize: 11, color: "var(--ink-3)", marginTop: 5 }}>
                    {ag.status_host} · max {(ag.max_rebate_bps / 100).toFixed(1)}% · ≥{ag.min_outage_minutes}m
                  </div>
                </div>
              ))
            )}
          </aside>

          {/* Right pane: Dossier or Create SLA */}
          <section className="panel">
            {mode === "new-sla" ? (
              <>
                <div className="panel-head">
                  <h2>Register New SLA Agreement</h2>
                </div>
                <div className="panel-body">
                  <form
                    onSubmit={(e) => {
                      e.preventDefault();
                      runWrite("create_agreement", [
                        providerAddr.trim(),
                        serviceName.trim(),
                        statusBaseUrl.trim(),
                        slaTerms.trim(),
                        Number(maxRebateBps),
                        Number(minOutageMinutes),
                      ]);
                    }}
                  >
                    <div className="field">
                      <label>Provider EVM address</label>
                      <input value={providerAddr} onChange={(e) => setProviderAddr(e.target.value)} placeholder="0x..." required />
                    </div>
                    <div className="field">
                      <label>Service name</label>
                      <input value={serviceName} onChange={(e) => setServiceName(e.target.value)} required />
                    </div>
                    <div className="field">
                      <label>Official HTTPS status page domain</label>
                      <input value={statusBaseUrl} onChange={(e) => setStatusBaseUrl(e.target.value)} required />
                      <div className="field-hint">Claims can only cite incident URLs hosted on this domain or its subdomains.</div>
                    </div>
                    <div className="field">
                      <label>SLA clause (plain English)</label>
                      <textarea value={slaTerms} onChange={(e) => setSlaTerms(e.target.value)} required />
                    </div>
                    <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 12 }}>
                      <div className="field">
                        <label>Max credit (bps, 1–10000)</label>
                        <input type="number" min={1} max={10000} value={maxRebateBps} onChange={(e) => setMaxRebateBps(e.target.value)} required />
                      </div>
                      <div className="field">
                        <label>Min outage threshold (minutes)</label>
                        <input type="number" min={1} max={43200} value={minOutageMinutes} onChange={(e) => setMinOutageMinutes(e.target.value)} required />
                      </div>
                    </div>
                    <button type="submit" className="btn btn-ink">
                      Sign &amp; Create Agreement
                    </button>
                  </form>
                </div>
              </>
            ) : !selectedAgreement ? (
              <div className="panel-body" style={{ fontSize: 13, color: "var(--ink-3)" }}>
                Select an SLA agreement from the left docket.
              </div>
            ) : (
              <>
                <div className="panel-head">
                  <h2>
                    SLA #{selectedAgreement.id} — {selectedAgreement.service_name}
                  </h2>
                  <div style={{ display: "flex", gap: 8, alignItems: "center" }}>
                    {statusTag(selectedAgreement.status)}
                    {selectedAgreement.status === "DRAFT" && (
                      <button
                        className="btn btn-ink btn-xs"
                        onClick={() => runWrite("confirm_agreement", [Number(selectedAgreement.id)])}
                      >
                        Confirm as Provider
                      </button>
                    )}
                    {selectedAgreement.status === "ACTIVE" && (
                      <button
                        className="btn btn-xs"
                        onClick={() => runWrite("close_agreement", [Number(selectedAgreement.id)])}
                      >
                        Close SLA
                      </button>
                    )}
                  </div>
                </div>
                <div className="panel-body">
                  <div className="kv-grid">
                    <div className="kv-k">Pinned status host</div>
                    <div className="kv-v mono">
                      <a href={selectedAgreement.status_base_url} target="_blank" rel="noreferrer">
                        {selectedAgreement.status_base_url} ↗
                      </a>
                    </div>
                    <div className="kv-k">SLA terms</div>
                    <div className="kv-v">{selectedAgreement.sla_terms}</div>
                    <div className="kv-k">Max rebate / min outage</div>
                    <div className="kv-v mono">
                      {selectedAgreement.max_rebate_bps} bps ({(selectedAgreement.max_rebate_bps / 100).toFixed(1)}%) ·{" "}
                      {selectedAgreement.min_outage_minutes} min
                    </div>
                    <div className="kv-k">Parties</div>
                    <div className="kv-v mono">
                      Client {SHORT(selectedAgreement.client)} · Provider {SHORT(selectedAgreement.provider)}
                    </div>
                  </div>

                  {/* Interactive Rebate Calculator */}
                  <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 10 }}>
                    <strong style={{ fontSize: 12 }}>Deterministic Outcome Tiers (strict_eq)</strong>
                    <label style={{ fontSize: 12, color: "var(--ink-3)" }}>
                      Monthly invoice ($):{" "}
                      <input
                        type="number"
                        min={0}
                        value={invoiceUsd}
                        onChange={(e) => setInvoiceUsd(Number(e.target.value) || 0)}
                        style={{ width: 84, padding: "2px 6px", border: "1px solid var(--line-strong)", borderRadius: 5 }}
                      />
                    </label>
                  </div>
                  <div className="tier-bar">
                    {OUTCOME_TIERS.map((t) => {
                      const bps = Math.floor((selectedAgreement.max_rebate_bps * t.pct) / 100);
                      const credit = ((invoiceUsd * bps) / 10000).toFixed(2);
                      const hit = agreementClaims.some((c) => c.outcome === t.key);
                      return (
                        <div key={t.key} className={`tier-cell ${hit ? "hit" : ""}`}>
                          <div>{t.label}</div>
                          <div className="mono" style={{ marginTop: 3 }}>{bps} bps</div>
                          <div className="mono" style={{ opacity: 0.8 }}>${credit}</div>
                        </div>
                      );
                    })}
                  </div>

                  <hr className="divider" />

                  <h3 style={{ margin: "0 0 10px", fontSize: 14 }}>Claims &amp; Rulings ({agreementClaims.length})</h3>
                  {agreementClaims.length === 0 ? (
                    <p style={{ fontSize: 13, color: "var(--ink-3)", margin: "0 0 14px" }}>No outage claims filed for this SLA yet.</p>
                  ) : (
                    agreementClaims.map((cl) => (
                      <div
                        key={cl.id}
                        style={{
                          border: "1px solid var(--line)",
                          borderRadius: 8,
                          padding: 14,
                          marginBottom: 12,
                          background: "var(--paper)",
                        }}
                      >
                        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8 }}>
                          <strong style={{ fontSize: 13 }}>Claim #{cl.id}</strong>
                          {statusTag(cl.status)}
                        </div>
                        <div className="mono" style={{ fontSize: 12, marginTop: 6 }}>
                          Source:{" "}
                          <a href={cl.incident_url} target="_blank" rel="noreferrer">
                            {cl.incident_url} ↗
                          </a>
                        </div>
                        <div style={{ fontSize: 13, color: "var(--ink-2)", marginTop: 4 }}>{cl.client_summary}</div>
                        {cl.status !== "PENDING" ? (
                          <>
                            <div className="mono" style={{ fontSize: 12, marginTop: 8 }}>
                              outcome={cl.outcome} · severity={cl.severity} · rebate={cl.awarded_rebate_bps} bps (
                              ${((invoiceUsd * cl.awarded_rebate_bps) / 10000).toFixed(2)} on ${invoiceUsd})
                            </div>
                            {cl.rationale && <div className="ruling-quote">{cl.rationale}</div>}
                          </>
                        ) : (
                          <div className="row-actions">
                            <button
                              className="btn btn-ink btn-xs"
                              onClick={() => runWrite("adjudicate_claim", [Number(cl.id)])}
                            >
                              Adjudicate via GenLayer Consensus
                            </button>
                          </div>
                        )}
                      </div>
                    ))
                  )}

                  {selectedAgreement.status === "ACTIVE" && (
                    <>
                      <hr className="divider" />
                      <h3 style={{ margin: "0 0 10px", fontSize: 14 }}>File New Outage Claim</h3>
                      <form
                        onSubmit={(e) => {
                          e.preventDefault();
                          runWrite("file_claim", [
                            Number(selectedAgreement.id),
                            incidentUrl.trim(),
                            clientSummary.trim(),
                          ]);
                        }}
                      >
                        <div className="field">
                          <label>Incident page URL</label>
                          <input value={incidentUrl} onChange={(e) => setIncidentUrl(e.target.value)} required />
                          {hostCheck && (
                            <div className={`field-hint ${hostCheck.ok ? "ok" : "bad"}`}>{hostCheck.msg}</div>
                          )}
                        </div>
                        <div className="field">
                          <label>Incident summary</label>
                          <textarea value={clientSummary} onChange={(e) => setClientSummary(e.target.value)} required />
                        </div>
                        <button type="submit" className="btn btn-ink" disabled={hostCheck && !hostCheck.ok}>
                          File Claim on SLA #{selectedAgreement.id}
                        </button>
                      </form>
                    </>
                  )}
                </div>
              </>
            )}
          </section>
        </div>
      </main>
    </>
  );
}
