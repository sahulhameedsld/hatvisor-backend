import React, { useEffect, useRef, useState } from "react";
import axios from "axios";
import "../styles/AIProjectDashboard.css";
const BASE = "http://13.233.251.108:5000/api/ai-agent/profile";

/* ================= API HELPER ================= */

const api = (method, path, data, options = {}) => axios({
    method,
    url: BASE + path,
    data,
    timeout: 35000,
    ...options,
    headers: {
        Authorization: `Bearer ${localStorage.getItem("authToken")}`
    }
}).then(r => r.data);

const errorText = e =>
    e.response?.data?.message || "Unable to complete request. Please try again.";
const hexOK = value =>
    /^#[0-9a-f]{6}$/i.test(value || "");
const toHex = rgb =>
    "#" + rgb.map(n =>
        Math.round(n)
            .toString(16)
            .padStart(2, "0")
    ).join("").toUpperCase();

/* ================= AUTOMATIC FONT COLOUR ================= */

function textColor(hex) {
    const rgb = hex.slice(1)
        .match(/../g)
        .map(v => parseInt(v, 16) / 255)
        .map(v =>
            v <= 0.04045
                ? v / 12.92
                : ((v + 0.055) / 1.055) ** 2.4
        );
    const l =
        rgb[0] * 0.2126 +
        rgb[1] * 0.7152 +
        rgb[2] * 0.0722;
    return (
        1.05 / (l + 0.05)
    ) >= (
        (l + 0.05) / 0.05
    )
        ? "#FFFFFF"
        : "#000000";
}

/* ================= EXTRACT ACTUAL IMAGE COLOURS ================= */

function getPalette(img) {
    const canvas = document.createElement("canvas");
    canvas.width = 64;
    canvas.height = 64;
    const ctx = canvas.getContext("2d");
    ctx.drawImage(
        img,
        0,
        0,
        64,
        64
    );
    const pixels = ctx.getImageData(
        0,
        0,
        64,
        64
    ).data;
    const bins = new Map();
    for (let i = 0; i < pixels.length; i += 4) {
        if (pixels[i + 3] < 128) {
            continue;
        }
        const rgb = [
            pixels[i],
            pixels[i + 1],
            pixels[i + 2]
        ];
        const key = rgb
            .map(v => Math.floor(v / 40))
            .join("-");
        const b = bins.get(key) || {
            n: 0,
            sum: [0, 0, 0]
        };
        b.n++;
        rgb.forEach(
            (v, j) => {
                b.sum[j] += v;
            }
        );
        bins.set(key, b);
    }
    return [...bins.values()]
        .sort((a, b) => b.n - a.n)
        .slice(0, 6)
        .map(b =>
            toHex(
                b.sum.map(n => n / b.n)
            )
        );
}

/* ================= DASHBOARD THEME WORKFLOW ================= */

function ThemeEditor({ request, onCompleted, busy, setBusy }) {
    const [info, setInfo] = useState(null);
    const [target, setTarget] = useState(
        request.data?.target === "project"
            ? "project"
            : "company"
    );
    const [projectId, setProjectId] = useState("");
    const [bg, setBg] = useState("#2D435C");
    const [fg, setFg] = useState("#FFFFFF");
    const [image, setImage] = useState("");
    const [palette, setPalette] = useState([]);
    const [imageNote, setImageNote] = useState("");
    const [error, setError] = useState("");
    const busyRef = useRef(false);
    const wantedProject = request.data?.projectName || "";

    /* ================= LOAD SETTINGS ================= */

    useEffect(() => {
        const controller = new AbortController();
        api(
            "get",
            "/theme",
            undefined,
            {
                signal: controller.signal
            }
        )
        .then(data => {
            if (controller.signal.aborted) {
                return;
            }
            setInfo(data);
            const matches = data.projects.filter(
                p => p.projectName.trim().toLowerCase() === wantedProject.trim().toLowerCase()
            );
            if (matches.length === 1 && wantedProject) {
                setProjectId(matches[0].projectId);
            }
        })
        .catch(e => {
            if (!controller.signal.aborted) {
                setError(errorText(e));
            }
        });
        return () => controller.abort();
    }, [wantedProject]);

    /* ================= CURRENT THEME ================= */

    const settings = info?.settings?.[target];
    const currentBg = settings?.headerBackground;
    const currentFg = settings?.headerFontColor;
    useEffect(() => {
        setBg(
            hexOK(currentBg)
                ? currentBg
                : "#2D435C"
        );
        setFg(
            hexOK(currentFg)
                ? currentFg
                : "#FFFFFF"
        );
    }, [target, currentBg, currentFg]);

    /* ================= LOAD REFERENCE IMAGE ================= */

    const hasImage = target === "company"
        ? info?.hasLogo
        : info?.projects?.find(
            p => p.projectId === projectId
          )?.hasCover;
    useEffect(() => {
        setPalette([]);
        setImage("");
        setImageNote("");
        if (
            !hasImage ||
            (
                target === "project" &&
                !projectId
            )
        ) {
            return;
        }
        const controller = new AbortController();
        let url = "";
        setImageNote(
            "Reading image colours..."
        );
        api(
            "get",
            "/theme-image",
            undefined,
            {
                params: {
                    target,
                    projectId
                },
                responseType: "blob",
                signal: controller.signal
            }
        )
        .then(blob => {
            if (controller.signal.aborted) {
                return;
            }
            url = URL.createObjectURL(blob);
            const img = new Image();
            img.onload = () => {
                if (controller.signal.aborted) {
                    return;
                }
                try {
                    const colors = getPalette(img);
                    setImage(url);
                    setPalette(colors);
                    setImageNote(
                        colors.length
                            ? ""
                            : "No usable colours found. Choose manually."
                    );
                } catch {
                    setImageNote("Unable to read image colours. Choose manually.");
                }
            };
            img.onerror = () => {
                if (!controller.signal.aborted) {
                    setImageNote("Unable to read image. Choose manually.");
                }
            };
            img.src = url;
        })
        .catch(() => {
            if (!controller.signal.aborted) {
                setImageNote("Reference image unavailable. Choose manually.");
            }
        });
        return () => {
            controller.abort();
            if (url) {
                URL.revokeObjectURL(url);
            }
        };
    }, [target, projectId, hasImage]);

    /* ================= CONFIRM THEME ================= */

    const save = async () => {
        if (busyRef.current || !info ||
            (
                target === "project" &&
                !projectId
            )
        ) {
            return;
        }
        const confirmed = window.confirm(
            target === "project"
                ? "Apply these header colours to ALL company projects?"
                : "Apply these Company Dashboard header colours?"
        );
        if (!confirmed) return;
        busyRef.current = true;
        setBusy(true);
        setError("");
        try {
            const result = await api(
                "put",
                "/theme",
                {
                    target,
                    projectId,
                    headerBackground: bg,
                    headerFontColor: fg,
                    confirmed: true
                }
            );
            onCompleted(result.answer);
        } catch (e) {
            setError(errorText(e));
        } finally {
            busyRef.current = false;
            setBusy(false);
        }
    };

    /* ================= THEME DISPLAY ================= */

    if (!info) {
        return (
            <p>{error || "Loading dashboard settings..."}</p>
        );
    }
    return (
        <div className="hv-pd-card">
            {error && (
                <p className="hv-pd-error">
                    {error}
                </p>
            )}
            <label>Dashboard</label>
            <select
                value={target}
                disabled={busy}
                onChange={e =>
                    setTarget(e.target.value)
                }
            >
                <option value="company">
                    Company Dashboard
                </option>
                <option value="project">
                    Project Dashboard
                </option>
            </select>
            {target === "project" && (
                <>
                    <label>Reference project</label>
                    <select
                        value={projectId}
                        disabled={busy}
                        onChange={e =>
                            setProjectId(e.target.value)
                        }
                    >
                        <option value="">Select project</option>
                        {info.projects.map(p => (
                            <option
                                key={p.projectId}
                                value={p.projectId}
                            >
                                {p.projectName}
                            </option>
                        ))}
                    </select>
                    <small>
                        Project colours are shared
                        across all company projects.
                    </small>
                </>
            )}
            {/* COMPANY LOGO OR PROJECT COVER */}
            {image && (
                <img
                    src={image}
                    alt={
                        target === "company"
                            ? "Company logo"
                            : "Project cover"
                    }
                    style={{
                        width: "100%",
                        maxHeight: 150,
                        objectFit: "contain"
                    }}
                />
            )}
            {imageNote && (
                <p>{imageNote}</p>
            )}
            {!hasImage && (
                <p>
                    No reference image selected.
                    Choose colours manually.
                </p>
            )}
            {/* IMAGE BASED COLOUR SUGGESTIONS */}
            {palette.length > 0 && (
                <>
                    <h4>Matching colours</h4>
                    <div style={{
                        display: "flex",
                        gap: 8,
                        flexWrap: "wrap"
                    }}>
                        {palette.map(color => (
                            <button
                                key={color}
                                disabled={busy}
                                type="button"
                                aria-label={color}
                                onClick={() => {
                                    setBg(color);
                                    setFg(textColor(color));
                                }}
                                style={{
                                    background: color,
                                    color: textColor(color),
                                    border: "1px solid #94a3b8",
                                    borderRadius: 6,
                                    padding: 10
                                }}
                            >
                                {color}
                            </button>
                        ))}
                    </div>
                </>
            )}
            {/* LIVE HEADER PREVIEW */}
            <div style={{
                background: bg,
                color: fg,
                padding: 15,
                borderRadius: 8,
                margin: "12px 0"
            }}>
                {target === "company"
                    ? info.companyName
                    : info.projects.find(
                        p => p.projectId === projectId
                      )?.projectName ||
                      "Project Dashboard"
                }
            </div>
            {/* MANUAL COLOUR SELECTION */}
            <label>
                Header background
                <input
                    type="color"
                    disabled={busy}
                    value={bg}
                    onChange={e => {
                        setBg(e.target.value);
                        setFg(textColor(e.target.value));
                    }}
                />
            </label>
            <label>
                Header font colour
                <input
                    type="color"
                    disabled={busy}
                    value={fg}
                    onChange={e =>
                        setFg(e.target.value)
                    }
                />
            </label>
            <button
                className="hv-pd-primary"
                disabled={
                    busy ||
                    (
                        target === "project" &&
                        !projectId
                    )
                }
                onClick={save}
            >
                {busy
                    ? "Saving..."
                    : "Confirm & Save"
                }
            </button>
        </div>
    );
}

/* ================= PERSONAL MESSAGE REQUEST ID ================= */

const newId = () =>
    Array.from(
        crypto.getRandomValues(
            new Uint8Array(12)
        ),
        n => n.toString(16).padStart(2, "0")
    ).join("");

/* ================= PERSONAL INBOX WORKFLOW ================= */

function PersonalInbox({ request, onCompleted, busy, setBusy, getImageUrl }) {
    const [period, setPeriod] = useState(
        request.data?.period === "all"
            ? "all"
            : "today"
    );
    const [items, setItems] = useState([]);
    const [more, setMore] = useState(false);
    const [selected, setSelected] = useState(null);
    const [instruction, setInstruction] =
        useState(
            request.data?.instruction || ""
        );
    const [draft, setDraft] = useState("");
    const [pending, setPending] = useState(null);
    const [loading, setLoading] = useState(true);
    const [error, setError] = useState("");
    const busyRef = useRef(false);

    /* ================= GET UNREAD MESSAGES ================= */

    useEffect(() => {
        const controller = new AbortController();
        setLoading(true);
        setError("");
        api(
            "get",
            "/inbox",
            undefined,
            {
                params: { period },
                signal: controller.signal
            }
        )
        .then(data => {
            if (!controller.signal.aborted) {
                setItems(data.messages);
                setMore(data.hasMore);
            }
        })
        .catch(e => {
            if (!controller.signal.aborted) {
                setError(errorText(e));
            }
        })
        .finally(() => {
            if (!controller.signal.aborted) {
                setLoading(false);
            }
        });
        return () => controller.abort();
    }, [period]);

    /* ================= DRAFT REPLY ================= */

    const generate = async () => {
        if (busyRef.current || !selected || !instruction.trim()) {
            return;
        }
        busyRef.current = true;
        setBusy(true);
        setError("");
        try {
            const data = await api(
                "post",
                "/draft",
                {
                    messageId: selected.messageId,
                    instruction
                }
            );
            setDraft(data.draft);
        } catch (e) {
            setError(errorText(e));
        } finally {
            busyRef.current = false;
            setBusy(false);
        }
    };

    /* ================= APPROVE AND SEND ================= */

    const send = async () => {
        if (busyRef.current || !selected || !draft.trim()) {
            return;
        }
        if (
            !pending &&
            !window.confirm(
                `Send this reply to ${selected.senderName}?`
            )
        ) {
            return;
        }
        const payload = pending || {
            requestId: newId(),
            messageId: selected.messageId,
            message: draft.trim(),
            confirmed: true
        };
        setPending(payload);
        busyRef.current = true;
        setBusy(true);
        setError("");
        try {
            const data = await api(
                "post",
                "/send",
                payload
            );
            onCompleted(data.answer);
        } catch (e) {
            setError(errorText(e) + " Retry the same reply, or check the manual chat before closing.");
        } finally {
            busyRef.current = false;
            setBusy(false);
        }
    };

    /* ================= INBOX INTERFACE ================= */

    return (
        <div className="hv-pd-card">
            {error && (
                <p className="hv-pd-error">
                    {error}
                </p>
            )}
            {!selected ? (
                <>
                    <select
                        value={period}
                        onChange={e =>
                            setPeriod(e.target.value)
                        }
                    >
                        <option value="today">
                            Today's unread messages
                        </option>
                        <option value="all">
                            All unread messages
                        </option>
                    </select>
                    {loading ? (
                        <p>Loading inbox...</p>
                    ) : !items.length ? (
                        <p>
                            {error
                                ? "Inbox unavailable."
                                : "No unread messages."
                            }
                        </p>
                    ) : (
                        items.map(m => (
                            <button
                                className="hv-pd-project"
                                key={m.messageId}
                                onClick={() => {
                                    setSelected(m);
                                    setDraft("");
                                    setError("");
                                }}
                            >
                                {m.senderPic && (
                                    <img 
                                        src={getImageUrl(m.senderPic)}
                                        alt=""
                                        style={{ width: 35, height: 35, borderRadius: "50%", objectFit: "cover" }}
                                    />
                                )}
                                <div style={{ textAlign: "left", overflowWrap: "anywhere" }}>
                                    <strong>{m.senderName}</strong>
                                    <p>{m.text}</p>
                                    <small>
                                        {new Date(
                                            m.createdAt
                                        ).toLocaleString(
                                            "en-IN",
                                            {
                                                timeZone:
                                                    "Asia/Kolkata"
                                            }
                                        )}
                                    </small>
                                </div>
                            </button>
                        ))
                    )}
                    {more && (
                        <p>
                            Showing the latest
                            100 unread messages.
                        </p>
                    )}
                </>
            ) : (
                <>
                    <button
                        disabled={
                            busy ||
                            Boolean(pending)
                        }
                        onClick={() =>
                            setSelected(null)
                        }
                    >
                        Choose another message
                    </button>
                    <h4>{selected.senderName}</h4>
                    <p>{selected.text}</p>
                    {/* USER INTENDED REPLY */}
                    <textarea className="hv-pd-textarea"
                        rows={3}
                        maxLength={2000}
                        disabled={
                            busy ||
                            Boolean(pending)
                        }
                        placeholder="What do you want to reply?"
                        value={instruction}
                        onChange={e =>
                            setInstruction(e.target.value)
                        }
                    />
                    <button
                        disabled={
                            busy ||
                            Boolean(pending) ||
                            !instruction.trim()
                        }
                        onClick={generate}
                    >
                        Generate professional reply
                    </button>
                    {/* EDITABLE AI DRAFT */}
                    <textarea
                        className="hv-pd-textarea"
                        rows={5}
                        maxLength={4000}
                        disabled={
                            busy ||
                            Boolean(pending)
                        }
                        placeholder="Review or type your reply"
                        value={draft}
                        onChange={e =>
                            setDraft(e.target.value)
                        }
                    />
                    {/* APPROVAL BUTTON */}
                    <button
                        className="hv-pd-primary"
                        onClick={send}
                        disabled={
                            busy ||
                            !draft.trim()
                        }
                    >
                        {busy
                            ? "Please wait..."
                            : pending
                                ? "Retry same reply"
                                : "Approve & Send"
                        }
                    </button>
                </>
            )}
        </div>
    );
}

/* ================= MAIN PROFILE WORKFLOW ================= */

export default function AIProfileWorkflow({ request, getImageUrl, onClose, onCompleted }) {
    const [busy, setBusy] = useState(false);
    const isTheme = request.action === "PROFILE_THEME";
    return (
        <div className="hv-pd-page">
            <header className="hv-pd-header">
                <button
                    type="button"
                    disabled={busy}
                    onClick={onClose}
                >
                    ‹
                </button>
                <div>
                    <strong>
                        {isTheme
                            ? "Dashboard Colours"
                            : "Personal Inbox"
                        }
                    </strong>
                    <small>Hatvisor AI Agent</small>
                </div>
                <button
                    type="button"
                    disabled={busy}
                    onClick={onClose}
                >
                    ×
                </button>
            </header>
            <main className="hv-pd-content">
                {isTheme ? (
                    <ThemeEditor
                        request={request}
                        busy={busy}
                        setBusy={setBusy}
                        onCompleted={onCompleted}
                    />
                ) : (
                    <PersonalInbox
                        request={request}
                        busy={busy}
                        setBusy={setBusy}
                        getImageUrl={getImageUrl}
                        onCompleted={onCompleted}
                    />
                )}
            </main>
        </div>
    );
}