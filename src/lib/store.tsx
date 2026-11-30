"use client";

import React, {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { buildDemoState, simulateAIAnalysis, USERS } from "./demo-data";
import { getSupabase, isSupabaseConfigured } from "./supabase";
import {
  alertToRow,
  deliveryToRow,
  detectionToRow,
  facilityToRow,
  rowToAlert,
  rowToDelivery,
  rowToDetection,
  rowToFacility,
  rowToTask,
  rowToTruck,
  rowToUser,
  taskToRow,
  truckToRow,
} from "./supabase-mappers";
import {
  AIAnalysis,
  Alert,
  AppUser,
  CleaningTask,
  Delivery,
  Facility,
  LayerKey,
  Severity,
  TaskStatus,
  Truck,
  WasteDetection,
} from "./types";

const STORAGE_KEY = "si-bridges-state-v1";

export type AppMode = "demo" | "supabase" | "loading";

export interface AppState {
  detections: WasteDetection[];
  trucks: Truck[];
  tasks: CleaningTask[];
  facilities: Facility[];
  deliveries: Delivery[];
  alerts: Alert[];
  users: AppUser[];
  currentUserId: string | null;
  loggedIn: boolean;
  layers: Record<LayerKey, boolean>;
}

interface Store extends AppState {
  mode: AppMode;
  currentUser: AppUser | null;
  authError: string;
  authBusy: boolean;
  actionError: string | null;
  clearActionError: () => void;
  login: (userId: string) => void;
  loginEmail: (email: string, password: string) => Promise<void>;
  loginGuest: () => Promise<void>;
  logout: () => void;
  setUser: (id: string) => void;
  toggleLayer: (k: LayerKey) => void;
  addDetection: (d: Omit<WasteDetection, "id" | "detectedAt" | "status">) => WasteDetection;
  reviewDetection: (id: string, decision: "approve" | "reject", opts?: { severity?: Severity; confidence?: number; note?: string }) => void;
  createTaskFromDetection: (detectionId: string, truckId?: string, priority?: CleaningTask["priority"]) => CleaningTask | null;
  updateTaskStatus: (taskId: string, status: TaskStatus, notes?: string) => void;
  assignTask: (taskId: string, truckId: string, team: string) => void;
  uploadTaskEvidence: (taskId: string) => void;
  completeAssignment: (taskId: string, file?: File) => Promise<void>;
  verifyTask: (taskId: string) => void;
  addDelivery: (delivery: Omit<Delivery, "id" | "timestamp" | "status">) => void;
  acknowledgeAlert: (id: string) => void;
  resolveAlert: (id: string) => void;
  setTruckStatus: (id: string, status: Truck["status"]) => void;
  setTruckGpsLive: (id: string, live: boolean) => void;
  reportTruckPosition: (id: string, lat: number, lng: number, speedKmh?: number) => void;
  updateFacilityLoad: (id: string, deltaTons: number) => void;
  simulateAI: (location: string, district: string, imageName?: string) => AIAnalysis;
}

const Ctx = createContext<Store | null>(null);

const DEFAULT_LAYERS: Record<LayerKey, boolean> = {
  detections: true,
  trucks: true,
  routes: false,
  tps: true,
  tpst: true,
  tpa: true,
  rivers: true,
};

const SUPABASE_MODE = isSupabaseConfigured;

function demoInitialState(): AppState {
  const d = buildDemoState();
  return { ...d, users: USERS, currentUserId: null, loggedIn: false, layers: DEFAULT_LAYERS };
}

function loadDemoState(): AppState {
  if (typeof window === "undefined") return demoInitialState();
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      return {
        ...parsed,
        users: USERS,
        loggedIn: !!parsed.currentUserId || parsed.loggedIn,
        currentUserId: parsed.currentUserId ?? null,
        layers: { ...DEFAULT_LAYERS, ...(parsed.layers ?? {}) },
      };
    }
  } catch {}
  return demoInitialState();
}

const emptyState = (): AppState => ({
  detections: [], trucks: [], tasks: [], facilities: [], deliveries: [], alerts: [],
  users: [], currentUserId: null, loggedIn: false, layers: DEFAULT_LAYERS,
});

export function AppProvider({ children }: { children: React.ReactNode }) {
  const [state, setState] = useState<AppState>(() => (SUPABASE_MODE ? emptyState() : loadDemoState()));
  const [mode, setMode] = useState<AppMode>(SUPABASE_MODE ? "loading" : "demo");
  const [authError, setAuthError] = useState("");
  const [authBusy, setAuthBusy] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const seq = useRef(1000);
  const supabase = getSupabase();
  const gpsLive = useRef<Set<string>>(new Set());
  const gpsWpBackup = useRef(new Map<string, { lat: number; lng: number }[]>());

  // ---------- data fetching (supabase) ----------
  const fetchAll = useCallback(async (sb: NonNullable<typeof supabase>) => {
    const [det, trk, tsk, fac, dlv, alt, usr] = await Promise.all([
      sb.from("detections").select("*, profiles!detections_verified_by_fkey(name)").order("detected_at", { ascending: false }),
      sb.from("trucks").select("*"),
      sb.from("cleaning_tasks").select("*, profiles!cleaning_tasks_created_by_fkey(name)").order("created_at", { ascending: false }),
      sb.from("facilities").select("*"),
      sb.from("deliveries").select("*").order("timestamp", { ascending: false }),
      sb.from("alerts").select("*").order("created_at", { ascending: false }),
      sb.from("profiles").select("id,name,email,role"),
    ]);
    setState((s) => ({
      ...s,
      detections: (det.data ?? []).map((r: any) => rowToDetection({ ...r, reviewed_by_name: r.profiles?.name })),
      trucks: (trk.data ?? []).map(rowToTruck),
      tasks: (tsk.data ?? []).map((r: any) => rowToTask({ ...r, created_by_name: r.profiles?.name })),
      facilities: (fac.data ?? []).map(rowToFacility),
      deliveries: (dlv.data ?? []).map(rowToDelivery),
      alerts: (alt.data ?? []).map(rowToAlert),
      users: (usr.data ?? []).map(rowToUser),
    }));
  }, []);

  // ---------- auth ----------
  useEffect(() => {
    if (!SUPABASE_MODE || !supabase) { setMode("demo"); return; }
    let mounted = true;
    (async () => {
      const { data: { session } } = await supabase.auth.getSession();
      if (!mounted) return;
      if (session) {
        await fetchAll(supabase);
        const { data: prof } = await supabase.from("profiles").select("id,name,email,role").eq("id", session.user.id).single();
        if (mounted && prof) {
          setState((s) => ({ ...s, currentUserId: prof.id, loggedIn: true }));
        }
        setMode("supabase");
      } else {
        setMode("supabase"); // show login screen
      }
    })();
    const { data: { subscription } } = supabase.auth.onAuthStateChange(async (event, session) => {
      if (event === "SIGNED_OUT") {
        setState(emptyState());
        setMode("supabase");
      } else if (session) {
        await fetchAll(supabase);
        const { data: prof } = await supabase.from("profiles").select("id,name,email,role").eq("id", session.user.id).single();
        setState((s) => ({ ...s, currentUserId: prof?.id ?? session.user.id, loggedIn: true }));
        setMode("supabase");
      }
    });
    return () => { mounted = false; subscription.unsubscribe(); };
  }, [supabase, fetchAll]);

  // ---------- realtime ----------
  useEffect(() => {
    if (!SUPABASE_MODE || !supabase || !state.loggedIn) return;
    let timer: ReturnType<typeof setTimeout>;
    const channel = supabase
      .channel("si-bridges-changes")
      .on("postgres_changes", { event: "*", schema: "public" }, () => {
        clearTimeout(timer);
        timer = setTimeout(() => fetchAll(supabase), 600);
      })
      .subscribe();
    return () => { clearTimeout(timer); supabase.removeChannel(channel); };
  }, [supabase, state.loggedIn, fetchAll]);

  // persist demo state only
  useEffect(() => {
    if (SUPABASE_MODE) return;
    try { localStorage.setItem(STORAGE_KEY, JSON.stringify(state)); } catch {}
  }, [state]);

  // ---------- simulated truck GPS ----------
  useEffect(() => {
    const t = setInterval(() => {
      setState((s) => ({
        ...s,
        trucks: s.trucks.map((tr) => {
          if (tr.status !== "active" || tr.waypoints.length < 2 || gpsLive.current.has(tr.id)) return tr;
          const wp = tr.waypoints;
          const next = (tr.wpIndex + 1) % wp.length;
          const target = wp[next];
          const dLat = target.lat - tr.lat;
          const dLng = target.lng - tr.lng;
          const dist = Math.hypot(dLat, dLng);
          const step = 0.0018;
          if (dist <= step) {
            return { ...tr, lat: target.lat, lng: target.lng, wpIndex: next, lastUpdate: new Date().toISOString() };
          }
          return {
            ...tr,
            lat: tr.lat + (dLat / dist) * step,
            lng: tr.lng + (dLng / dist) * step,
            lastUpdate: new Date().toISOString(),
          };
        }),
      }));
    }, 2500);
    return () => clearInterval(t);
  }, []);

  // persist simulated positions to supabase (throttled ~20s)
  const tickRef = useRef(0);
  useEffect(() => {
    if (!SUPABASE_MODE || !supabase) return;
    tickRef.current++;
    if (tickRef.current % 8 !== 0) return;
    // upsert FULL rows — partial upsert attempts INSERT with null NOT NULL
    // columns (plate, name, ...) for missing trucks and fails with 400.
    const full = state.trucks.filter((t) => t.status === "active").map(truckToRow);
    if (full.length) supabase.from("trucks").upsert(full).then(({ error }) => { if (error) console.error("truck sync", error); });
  }, [state.trucks, supabase]);

  const currentUser = useMemo(
    () => state.users.find((u) => u.id === state.currentUserId) ?? null,
    [state.users, state.currentUserId]
  );

  const actions = useMemo((): Store => {
    const sb = supabase;

    const patchDetection = (id: string, p: Partial<WasteDetection>) => {
      setState((s) => ({ ...s, detections: s.detections.map((d) => (d.id === id ? { ...d, ...p } : d)) }));
      if (sb) {
        const row: Record<string, unknown> = {};
        if (p.status) row.status = p.status;
        if (p.severity) row.severity = p.severity;
        if (p.confidence) row.confidence = p.confidence;
        if (p.aiClass !== undefined) row.ai_class = p.aiClass;
        if (p.observations) row.observations = p.observations;
        if (p.reviewedAt !== undefined) row.reviewed_at = p.reviewedAt;
        if (p.reviewNote !== undefined) row.review_note = p.reviewNote;
        if (p.aiSeverity !== undefined) row.ai_severity = p.aiSeverity;
        if (p.aiConfidence !== undefined) row.ai_confidence = p.aiConfidence;
        if (p.reviewedBy !== undefined) row.verified_by = state.currentUserId;
        if (p.recommendedAction !== undefined) row.recommended_action = p.recommendedAction;
        if (Object.keys(row).length) sb.from("detections").update(row).eq("id", id).then(({ error }) => error && console.error(error));
      }
    };

    const genId = (prefix: string) => `${prefix}-${Date.now().toString(36).toUpperCase()}${Math.floor(Math.random() * 900 + 100)}`;

    return {
      ...state,
      mode: SUPABASE_MODE ? mode : "demo",
      currentUser,
      authError,
      authBusy,
      actionError,
      clearActionError: () => setActionError(null),

      login: (userId) => {
        setState((s) => ({ ...s, currentUserId: userId, loggedIn: true }));
        try { localStorage.setItem("si-bridges-user", userId); } catch {}
      },
      loginEmail: async (email, password) => {
        if (!sb) return;
        setAuthBusy(true); setAuthError("");
        const { error } = await sb.auth.signInWithPassword({ email, password });
        setAuthBusy(false);
        if (error) setAuthError(error.message);
      },
      loginGuest: async () => {
        if (!sb) {
          // Demo mode: sign in as the built-in guest user
          const guest = state.users.find((u) => u.role === "user") ?? state.users[0];
          if (guest) setState((s) => ({ ...s, currentUserId: guest.id, loggedIn: true }));
          return;
        }
        setAuthBusy(true); setAuthError("");
        const { error } = await sb.auth.signInAnonymously();
        setAuthBusy(false);
        if (error) setAuthError(error.message || "Anonymous sign-in is disabled. Enable it in Supabase → Authentication → Sign In / Providers → Anonymous.");
      },
      logout: () => {
        if (sb) sb.auth.signOut();
        setState((s) => ({ ...s, currentUserId: null, loggedIn: false }));
      },
      setUser: (id) => {
        if (SUPABASE_MODE) return; // real users managed by auth
        setState((s) => ({ ...s, currentUserId: id }));
      },
      toggleLayer: (k) => setState((s) => ({ ...s, layers: { ...s.layers, [k]: !s.layers[k] } })),

      addDetection: (d) => {
        const det: WasteDetection = {
          ...d,
          id: genId("DET"),
          detectedAt: new Date().toISOString(),
          status: "new",
          // DB column is int — clamp/round so decimal AI scores can't fail the insert
          confidence: Math.min(100, Math.max(0, Math.round(d.confidence))),
        };
        setState((s) => ({ ...s, detections: [det, ...s.detections] }));
        if (sb) {
          // No verified_by — the reporter is not the reviewer; avoids FK issues for anonymous users
          sb.from("detections").insert(detectionToRow(det)).then(({ error }) => {
            if (error) console.error("Detection insert failed:", error.message);
          });
          if (d.severity === "high") {
            const alert: Alert = {
              id: genId("ALT"), type: "high_waste", severity: "critical",
              title: "High waste accumulation detected",
              message: `${d.location}, ${d.district} — new AI detection.`,
              createdAt: det.detectedAt, status: "open", relatedId: det.id,
            };
            setState((s) => ({ ...s, alerts: [alert, ...s.alerts] }));
            sb.from("alerts").insert(alertToRow(alert)).then(({ error }) => error && console.error(error));
          }
        } else if (d.severity === "high") {
          setState((s) => ({
            ...s,
            alerts: [{
              id: `ALT-U${seq.current++}`, type: "high_waste", severity: "critical",
              title: "High waste accumulation detected",
              message: `${d.location}, ${d.district} — new AI detection.`,
              createdAt: det.detectedAt, status: "open", relatedId: det.id,
            }, ...s.alerts],
          }));
        }
        return det;
      },

      reviewDetection: (id, decision, opts) => {
        const reviewer = currentUser?.name ?? "Operator";
        const now = new Date().toISOString();
        setState((s) => {
          const d = s.detections.find((x) => x.id === id);
          if (!d) return s;
          return {
            ...s,
            detections: s.detections.map((x) =>
              x.id === id
                ? {
                    ...x,
                    status: decision === "approve" ? "verified" : "rejected",
                    severity: opts?.severity ?? x.severity,
                    confidence: opts?.confidence ?? x.confidence,
                    aiSeverity: x.aiSeverity ?? x.severity,
                    aiConfidence: x.aiConfidence ?? x.confidence,
                    reviewedBy: reviewer,
                    reviewedAt: now,
                    reviewNote: opts?.note?.trim() || undefined,
                  }
                : x
            ),
          };
        });
        if (sb) {
          const row: Record<string, unknown> = {
            status: decision === "approve" ? "verified" : "rejected",
            reviewed_at: now,
            review_note: opts?.note?.trim() || null,
            verified_by: state.currentUserId,
          };
          if (opts?.severity) row.severity = opts.severity;
          if (opts?.confidence !== undefined) row.confidence = opts.confidence;
          sb.from("detections").update(row).eq("id", id).then(({ error }) => error && console.error(error));
          // persist AI-original snapshot once
          const d0 = state.detections.find((x) => x.id === id);
          if (d0 && d0.aiSeverity === undefined) {
            sb.from("detections").update({ ai_severity: d0.severity, ai_confidence: d0.confidence }).eq("id", id).then(() => {});
          }
        }
      },

      createTaskFromDetection: (detectionId, truckId, priority) => {
        let created: CleaningTask | null = null;
        setState((s) => {
          const det = s.detections.find((d) => d.id === detectionId);
          if (!det) return s;
          const truck = truckId ? s.trucks.find((t) => t.id === truckId) : undefined;
          const task: CleaningTask = {
            id: genId("TSK"),
            title: `Clean ${det.severity} accumulation — ${det.location}`,
            location: det.location,
            district: det.district,
            lat: det.lat,
            lng: det.lng,
            priority: priority ?? (det.severity === "high" ? "critical" : det.severity === "moderate" ? "high" : "medium"),
            status: truck ? "assigned" : "pending",
            detectionId,
            truckId: truck?.id,
            team: truck?.team,
            createdBy: currentUser?.name ?? "System",
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
          };
          created = task;
          return {
            ...s,
            tasks: [task, ...s.tasks],
            detections: s.detections.map((d) => (d.id === detectionId ? { ...d, status: "assigned" as const } : d)),
          };
        });
        if (sb && created) {
          sb.from("cleaning_tasks").insert({ ...taskToRow(created), created_by: state.currentUserId }).then(({ error }) => {
            if (!error) {
              setActionError(null);
              sb.from("detections").update({ status: "assigned" }).eq("id", detectionId).then(({ error: e2 }) => e2 && console.error(e2));
              return;
            }
            // Insert rejected (missing column / RLS / FK) — remove the ghost
            // task and release the detection back to 'verified' so admin can retry.
            console.error("createTaskFromDetection insert failed:", error.message);
            setActionError(`Task creation failed: ${error.message}`);
            setState((s) => ({
              ...s,
              tasks: s.tasks.filter((t) => t.id !== created!.id),
              detections: s.detections.map((d) => (d.id === detectionId && d.status === "assigned" ? { ...d, status: "verified" as const } : d)),
            }));
            sb.from("detections").update({ status: "verified" }).eq("id", detectionId).then(() => {});
          });
        }
        return created;
      },

      updateTaskStatus: (taskId, status, notes) => {
        setState((s) => ({
          ...s,
          tasks: s.tasks.map((t) =>
            t.id === taskId ? { ...t, status, updatedAt: new Date().toISOString(), notes: notes ?? t.notes } : t
          ),
        }));
        if (sb) {
          sb.from("cleaning_tasks").update({ status, notes: notes ?? null, updated_at: new Date().toISOString() }).eq("id", taskId)
            .then(({ error }) => {
              if (error) { console.error(error); setActionError(`Status update failed: ${error.message}`); }
              else setActionError(null);
            });
        }
      },

      assignTask: (taskId, truckId, team) => {
        setState((s) => ({
          ...s,
          tasks: s.tasks.map((t) =>
            t.id === taskId ? { ...t, truckId, team, status: "assigned" as TaskStatus, updatedAt: new Date().toISOString() } : t
          ),
        }));
        if (sb) {
          sb.from("cleaning_tasks").update({ truck_id: truckId, team, status: "assigned", updated_at: new Date().toISOString() }).eq("id", taskId)
            .then(({ error }) => {
              if (error) { console.error(error); setActionError(`Assign failed: ${error.message}`); }
              else setActionError(null);
            });
        }
      },

      completeAssignment: async (taskId, file) => {
        let evidenceUrl: string | undefined;
        if (file && sb) {
          try {
            const path = `evidence/${taskId}-${Date.now()}.jpg`;
            const { error } = await sb.storage.from("detection-images").upload(path, file, { contentType: file.type || "image/jpeg" });
            if (!error) evidenceUrl = sb.storage.from("detection-images").getPublicUrl(path).data.publicUrl;
          } catch { /* evidence optional if storage unavailable */ }
        } else if (file) {
          evidenceUrl = URL.createObjectURL(file); // demo mode
        }
        // Driver completion auto-publishes: task is verified and the linked
        // detection is resolved, so the result appears on /cleaned immediately.
        const detId = state.tasks.find((t) => t.id === taskId)?.detectionId;
        setState((s) => ({
          ...s,
          tasks: s.tasks.map((t) =>
            t.id === taskId
              ? { ...t, status: "completed" as TaskStatus, verified: true, evidenceUploaded: true, evidenceUrl: evidenceUrl ?? t.evidenceUrl, updatedAt: new Date().toISOString() }
              : t
          ),
          detections: s.detections.map((d) => (d.id === detId ? { ...d, status: "resolved" as const } : d)),
        }));
        if (sb) {
          sb.from("cleaning_tasks").update({
            status: "completed",
            verified: true,
            verified_by: state.currentUserId,
            evidence_uploaded: true,
            evidence_url: evidenceUrl ?? null,
            updated_at: new Date().toISOString(),
          }).eq("id", taskId).then(({ error }) => {
            if (error) { console.error(error); setActionError(`Complete failed: ${error.message}`); }
            else setActionError(null);
          });
          if (detId) sb.from("detections").update({ status: "resolved" }).eq("id", detId).then(({ error }) => error && console.error(error));
        }
      },

      uploadTaskEvidence: (taskId) => {
        setState((s) => ({
          ...s,
          tasks: s.tasks.map((t) => (t.id === taskId ? { ...t, evidenceUploaded: true, updatedAt: new Date().toISOString() } : t)),
        }));
        if (sb) sb.from("cleaning_tasks").update({ evidence_uploaded: true }).eq("id", taskId).then(({ error }) => error && console.error(error));
      },

      verifyTask: (taskId) => {
        const detId = state.tasks.find((t) => t.id === taskId)?.detectionId;
        setState((s) => ({
          ...s,
          tasks: s.tasks.map((t) => (t.id === taskId ? { ...t, verified: true, status: "completed" as TaskStatus, updatedAt: new Date().toISOString() } : t)),
          detections: s.detections.map((d) => (d.id === detId ? { ...d, status: "resolved" as const } : d)),
        }));
        if (sb) {
          sb.from("cleaning_tasks").update({ verified: true, verified_by: state.currentUserId, status: "completed", updated_at: new Date().toISOString() }).eq("id", taskId)
            .then(({ error }) => error && console.error(error));
          if (detId) sb.from("detections").update({ status: "resolved" }).eq("id", detId).then(({ error }) => error && console.error(error));
        }
      },

      addDelivery: (delivery) => {
        const d: Delivery = { ...delivery, id: genId("DLV"), timestamp: new Date().toISOString(), status: "completed" };
        setState((s) => ({
          ...s,
          deliveries: [d, ...s.deliveries],
          facilities: s.facilities.map((f) =>
            f.id === delivery.facilityId ? { ...f, currentLoadTons: Math.min(f.capacityTons, f.currentLoadTons + delivery.weightKg / 1000) } : f
          ),
        }));
        if (sb) {
          sb.from("deliveries").insert(deliveryToRow(d)).then(({ error }) => error && console.error(error));
          const fac = state.facilities.find((f) => f.id === delivery.facilityId);
          if (fac) {
            const newLoad = Math.min(fac.capacityTons, fac.currentLoadTons + delivery.weightKg / 1000);
            sb.from("facilities").update({ current_load_tons: newLoad }).eq("id", fac.id).then(({ error }) => error && console.error(error));
          }
        }
      },

      acknowledgeAlert: (id) => {
        setState((s) => ({ ...s, alerts: s.alerts.map((a) => (a.id === id ? { ...a, status: "acknowledged" as const } : a)) }));
        if (sb) sb.from("alerts").update({ status: "acknowledged", acknowledged_by: state.currentUserId }).eq("id", id).then(({ error }) => error && console.error(error));
      },
      resolveAlert: (id) => {
        setState((s) => ({ ...s, alerts: s.alerts.map((a) => (a.id === id ? { ...a, status: "resolved" as const } : a)) }));
        if (sb) sb.from("alerts").update({ status: "resolved", resolved_by: state.currentUserId, resolved_at: new Date().toISOString() }).eq("id", id).then(({ error }) => error && console.error(error));
      },

      setTruckStatus: (id, status) => {
        setState((s) => ({ ...s, trucks: s.trucks.map((t) => (t.id === id ? { ...t, status, lastUpdate: new Date().toISOString() } : t)) }));
        if (sb) sb.from("trucks").update({ status, last_update: new Date().toISOString() }).eq("id", id).then(({ error }) => error && console.error(error));
      },

      setTruckGpsLive: (id, live) => {
        const truck = state.trucks.find((t) => t.id === id);
        if (live) {
          gpsLive.current.add(id);
          // Clear waypoints so simulated movement can't override real GPS — locally and in DB
          if (truck && truck.waypoints.length > 0) {
            gpsWpBackup.current.set(id, truck.waypoints);
            setState((s) => ({ ...s, trucks: s.trucks.map((t) => (t.id === id ? { ...t, waypoints: [] } : t)) }));
            if (sb) sb.from("trucks").update({ waypoints: [] }).eq("id", id).then(({ error }) => error && console.error(error));
          }
          // Force status active so the truck shows as moving
          if (truck && truck.status !== "active") {
            setState((s) => ({ ...s, trucks: s.trucks.map((t) => (t.id === id ? { ...t, status: "active" as const } : t)) }));
            if (sb) sb.from("trucks").update({ status: "active" }).eq("id", id).then(({ error }) => error && console.error(error));
          }
        } else {
          gpsLive.current.delete(id);
          const wp = gpsWpBackup.current.get(id);
          if (wp) {
            gpsWpBackup.current.delete(id);
            setState((s) => ({ ...s, trucks: s.trucks.map((t) => (t.id === id ? { ...t, waypoints: wp } : t)) }));
            if (sb) sb.from("trucks").update({ waypoints: wp }).eq("id", id).then(({ error }) => error && console.error(error));
          }
        }
      },

      reportTruckPosition: (id, lat, lng, speedKmh) => {
        const now = new Date().toISOString();
        setState((s) => ({
          ...s,
          trucks: s.trucks.map((t) =>
            t.id === id ? { ...t, lat, lng, speedKmh: speedKmh ?? t.speedKmh, lastUpdate: now } : t
          ),
        }));
        if (sb) {
          sb.from("trucks")
            .upsert({ id, lat, lng, speed_kmh: speedKmh ?? undefined, last_update: now })
            .then(({ error }) => error && console.error(error));
        }
      },

      updateFacilityLoad: (id, deltaTons) => {
        setState((s) => ({
          ...s,
          facilities: s.facilities.map((f) =>
            f.id === id ? { ...f, currentLoadTons: Math.max(0, Math.min(f.capacityTons, f.currentLoadTons + deltaTons)) } : f
          ),
        }));
        const f = state.facilities.find((x) => x.id === id);
        if (sb && f) {
          const newLoad = Math.max(0, Math.min(f.capacityTons, f.currentLoadTons + deltaTons));
          sb.from("facilities").update({ current_load_tons: newLoad }).eq("id", id).then(({ error }) => error && console.error(error));
        }
      },

      simulateAI: (location, district, imageName) => simulateAIAnalysis(location, district, imageName),
    };
  }, [state, currentUser, mode, authError, authBusy, supabase]);

  return <Ctx.Provider value={actions}>{children}</Ctx.Provider>;
}

export function useStore() {
  const ctx = useContext(Ctx);
  if (!ctx) throw new Error("useStore must be used within AppProvider");
  return ctx;
}

export function useCan(roles: string[]) {
  const { currentUser } = useStore();
  return currentUser ? roles.includes(currentUser.role) : false;
}
