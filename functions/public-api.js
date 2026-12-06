// ================================================================
// API PÚBLICA DE BARBEROS (Cloud Functions "callable")
// ----------------------------------------------------------------
// Los clientes ya NO leen /citas ni /canjes directamente: las reglas de
// Firebase solo dejan leer/escribir eso al admin de la barbería y a los
// fundadores. Todo lo que necesita un cliente pasa por estas funciones,
// que devuelven únicamente lo que ese cliente tiene derecho a ver.
//
//   getAvailability     → horarios ocupados (sin nombres ni teléfonos)
//   createAppointment   → agenda una cita validando todo en el servidor
//   lookupAppointment   → busca UNA cita con teléfono + folio
//   cancelAppointment   → cancela UNA cita con teléfono + folio
//   getLoyalty          → sellos de un teléfono
//   requestRedemption   → pide un canje de lealtad
// ================================================================

const { onCall, HttpsError } = require("firebase-functions/v2/https");
const admin = require("firebase-admin");
const crypto = require("crypto");

const db = () => admin.database();
const TZ = "America/Monterrey";

// Límites de citas por mes según plan (espejo de src/utils/plans.js)
const PLAN_MAX_CITAS_MES = { basico: 150, profesional: 400 };
const PLANS_WITH_LOYALTY = ["premium", "multisucursal"];

// ── Utilidades ───────────────────────────────────────────────────
const fail = (code, message) => { throw new HttpsError(code, message); };

const todayStr = () => new Intl.DateTimeFormat("en-CA", { timeZone: TZ }).format(new Date());

const normPhone = (p) => String(p || "").replace(/\D/g, "").slice(-10);

const str = (v, max) => String(v == null ? "" : v).trim().slice(0, max);

const FOLIO_CHARS = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
const newFolio = () => {
  let f = "";
  for (let i = 0; i < 6; i++) f += FOLIO_CHARS[crypto.randomInt(FOLIO_CHARS.length)];
  return f;
};

// Carga y valida la barbería. Devuelve su config.
async function loadShop(slug) {
  if (typeof slug !== "string" || !/^[a-z0-9-]{1,50}$/.test(slug)) {
    fail("invalid-argument", "Barbería inválida.");
  }
  const snap = await db().ref(`barberias/${slug}/config`).once("value");
  const config = snap.val();
  if (!config) fail("not-found", "Barbería no encontrada.");
  if (config.activa === false) fail("failed-precondition", "Barbería no disponible.");
  return config;
}

const listFrom = (snap) => {
  const out = [];
  snap.forEach((c) => { out.push({ ...c.val(), id: c.key }); });
  return out;
};

// Citas con fecha >= desde (usa .indexOn date)
async function citasDesde(slug, desde) {
  const snap = await db().ref(`barberias/${slug}/citas`).orderByChild("date").startAt(desde).once("value");
  return listFrom(snap);
}

// Todas las citas de la barbería (para lealtad)
async function todasLasCitas(slug) {
  const snap = await db().ref(`barberias/${slug}/citas`).once("value");
  return listFrom(snap);
}

// ¿El horario está bloqueado? (espejo de isTimeBlocked del cliente)
function isBlocked(blocks, barberId, date, time) {
  return blocks.some((b) => {
    if (b.barberId !== "all" && String(b.barberId) !== String(barberId)) return false;
    if (b.type === "fullDay") return b.date === date;
    if (b.type === "range") return date >= b.date && date <= b.endDate;
    if (b.type === "hours") return b.date === date && Array.isArray(b.hours) && b.hours.includes(time);
    return false;
  });
}

const DAY_KEYS = ["dom", "lun", "mar", "mie", "jue", "vie", "sab"];

// Busca una cita por folio + teléfono (ambos deben coincidir)
async function findByFolioAndPhone(slug, folio, phone) {
  const cleanFolio = str(folio, 6).toUpperCase();
  if (cleanFolio.length !== 6 || normPhone(phone).length < 7) {
    fail("invalid-argument", "Folio o teléfono inválido.");
  }
  const snap = await db().ref(`barberias/${slug}/citas`).orderByChild("folio").equalTo(cleanFolio).once("value");
  const match = listFrom(snap).find((a) => normPhone(a.phone) === normPhone(phone));
  return match || null;
}

// Lo que se le devuelve al dueño de la cita (sin campos internos)
const publicAppointment = (a) => ({
  id: a.id,
  client: a.client,
  phone: a.phone,
  client_email: a.client_email || "",
  barberId: a.barberId,
  service: a.service || null,
  date: a.date,
  time: a.time,
  notes: a.notes || "",
  productos: a.productos || null,
  totalProductos: a.totalProductos || null,
  folio: a.folio,
  status: a.status,
  createdAt: a.createdAt || null,
});

const OPTS = { cors: true, maxInstances: 20 };

// ── 1. Disponibilidad ────────────────────────────────────────────
// Devuelve citas "anonimizadas" del mes en curso en adelante: solo
// barbero, fecha, hora y estado. Sirve para pintar horarios ocupados y
// contar el límite mensual del plan.
exports.getAvailability = onCall(OPTS, async (request) => {
  const slug = request.data?.slug;
  await loadShop(slug);
  const today = todayStr();
  const monthStart = today.slice(0, 7) + "-01";
  const citas = await citasDesde(slug, monthStart);
  return {
    appointments: citas
      .filter((a) => a.status !== "cancelada" && a.date && a.time)
      .map((a) => ({ id: a.id, barberId: a.barberId, date: a.date, time: a.time, status: a.status })),
  };
});

// ── 2. Crear cita ────────────────────────────────────────────────
exports.createAppointment = onCall(OPTS, async (request) => {
  const d = request.data || {};
  const slug = d.slug;
  const config = await loadShop(slug);
  const base = `barberias/${slug}`;

  // Campos básicos
  const client = str(d.client, 100);
  if (client.length < 2 || !/^[a-zA-ZáéíóúÁÉÍÓÚñÑüÜ\s.'-]+$/.test(client)) fail("invalid-argument", "NOMBRE_INVALIDO");
  const phone = str(d.phone, 20);
  if (!/^[\d\s+\-()]{8,20}$/.test(phone)) fail("invalid-argument", "TELEFONO_INVALIDO");
  const email = str(d.client_email, 100).toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) fail("invalid-argument", "EMAIL_INVALIDO");
  const date = str(d.date, 10);
  const time = str(d.time, 5);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !/^\d{2}:\d{2}$/.test(time)) fail("invalid-argument", "FECHA_INVALIDA");
  const today = todayStr();
  if (date < today) fail("invalid-argument", "FECHA_PASADA");
  const notes = str(d.notes, 500);

  // Barbero activo
  const barberId = str(d.barberId, 100);
  const [barberSnap, serviciosSnap, productosSnap, bloqueosSnap] = await Promise.all([
    db().ref(`${base}/barberos/${barberId}`).once("value"),
    db().ref(`${base}/servicios`).once("value"),
    db().ref(`${base}/productos`).once("value"),
    db().ref(`${base}/bloqueos`).once("value"),
  ]);
  if (!barberId || !barberSnap.exists() || barberSnap.val().active === false) fail("invalid-argument", "BARBERO_INVALIDO");

  // Horario del negocio: día activo y hora dentro del rango
  const horario = config.horario || {};
  const dayKey = DAY_KEYS[new Date(date + "T12:00:00Z").getUTCDay()];
  if (horario.dias_activos && horario.dias_activos[dayKey] === false) fail("failed-precondition", "DIA_CERRADO");
  const [h, m] = time.split(":").map(Number);
  const minutes = h * 60 + m;
  const toMin = (s, def) => { const [a, b] = String(s || def).split(":").map(Number); return a * 60 + b; };
  if (minutes < toMin(horario.hora_inicio, "09:00") || minutes >= toMin(horario.hora_fin, "20:00")) {
    fail("failed-precondition", "FUERA_DE_HORARIO");
  }

  // Servicio: si la barbería tiene catálogo, se usa SU registro (precio real)
  let service;
  const servicios = listFrom(serviciosSnap);
  if (servicios.length > 0) {
    service = servicios.find((s) => String(s.id) === String(d.service?.id));
    if (!service) fail("invalid-argument", "SERVICIO_INVALIDO");
  } else {
    const s = d.service || {};
    service = { id: str(s.id, 50), name: str(s.name, 80), price: Math.max(0, Math.min(100000, Number(s.price) || 0)), duration: Math.max(5, Math.min(480, Number(s.duration) || 30)) };
    if (!service.name) fail("invalid-argument", "SERVICIO_INVALIDO");
  }

  // Productos: precio y nombre salen de la base de datos, no del cliente
  let productos = null;
  let totalProductos = null;
  if (Array.isArray(d.productos) && d.productos.length > 0) {
    const catalogo = listFrom(productosSnap);
    productos = d.productos.slice(0, 20).map((p) => {
      const real = catalogo.find((c) => String(c.id) === String(p?.id));
      if (!real) fail("invalid-argument", "PRODUCTO_INVALIDO");
      const maxQty = real.cantidad == null ? 99 : Math.max(0, Number(real.cantidad));
      const qty = Math.max(1, Math.min(maxQty || 1, Math.floor(Number(p.qty) || 1)));
      return { id: real.id, name: real.name || "", price: Number(real.price) || 0, qty, image: real.image || "" };
    });
    totalProductos = productos.reduce((s, p) => s + p.price * p.qty, 0);
  }

  // Bloqueos de horario
  if (isBlocked(listFrom(bloqueosSnap), barberId, date, time)) fail("failed-precondition", "HORARIO_BLOQUEADO");

  // Límites: plan, teléfono y ritmo de reservas
  const monthStart = today.slice(0, 7) + "-01";
  const citas = await citasDesde(slug, monthStart);
  const activas = citas.filter((a) => a.status !== "cancelada");

  const maxMes = PLAN_MAX_CITAS_MES[config.plan];
  if (maxMes != null && activas.filter((a) => String(a.date).startsWith(today.slice(0, 7))).length >= maxMes) {
    fail("resource-exhausted", "AGENDA_LLENA");
  }
  if (activas.filter((a) => normPhone(a.phone) === normPhone(phone) && a.date === date).length >= 2) {
    fail("resource-exhausted", "LIMITE_TELEFONO_DIA");
  }
  const hourAgo = new Date(Date.now() - 60 * 60 * 1000).toISOString();
  const recientes = (await db().ref(`${base}/citas`).orderByChild("createdAt").startAt(hourAgo).once("value"));
  const recientesList = listFrom(recientes);
  if (recientesList.filter((a) => normPhone(a.phone) === normPhone(phone)).length >= 5) fail("resource-exhausted", "DEMASIADAS_CITAS");
  if (recientesList.length >= 40) fail("resource-exhausted", "DEMASIADAS_CITAS");

  // Bloqueo del horario mientras se escribe (evita dos reservas simultáneas)
  const lockRef = db().ref(`${base}/private/slotLocks/${barberId.replace(/[.#$/\[\]]/g, "_")}_${date}_${time.replace(":", "")}`);
  const lock = await lockRef.transaction((cur) => {
    if (cur && Date.now() - cur < 15000) return; // alguien lo está reservando ahora
    return Date.now();
  });
  if (!lock.committed) fail("aborted", "HORARIO_OCUPADO");

  try {
    // Re-verificar con el lock tomado
    const mismas = (await citasDesde(slug, date)).filter((a) =>
      a.date === date && a.time === time && String(a.barberId) === String(barberId) && a.status !== "cancelada");
    if (mismas.length > 0) fail("aborted", "HORARIO_OCUPADO");

    const newRef = db().ref(`${base}/citas`).push();
    const appointment = {
      client, phone, client_email: email, barberId, service, date, time, notes,
      productos, totalProductos,
      folio: newFolio(), status: "pendiente", createdAt: new Date().toISOString(),
    };
    await newRef.set(appointment);
    return { appointment: { ...appointment, id: newRef.key } };
  } finally {
    await lockRef.remove().catch(() => {});
  }
});

// ── 3. Buscar una cita (teléfono + folio) ────────────────────────
exports.lookupAppointment = onCall(OPTS, async (request) => {
  const { slug, folio, phone } = request.data || {};
  await loadShop(slug);
  const found = await findByFolioAndPhone(slug, folio, phone);
  return { appointment: found ? publicAppointment(found) : null };
});

// ── 4. Cancelar una cita (teléfono + folio) ──────────────────────
exports.cancelAppointment = onCall(OPTS, async (request) => {
  const { slug, folio, phone } = request.data || {};
  await loadShop(slug);
  const found = await findByFolioAndPhone(slug, folio, phone);
  if (!found) fail("not-found", "CITA_NO_ENCONTRADA");
  if (found.status !== "pendiente" && found.status !== "confirmada") fail("failed-precondition", "CITA_NO_CANCELABLE");
  const now = new Date().toISOString();
  await db().ref(`barberias/${slug}/citas/${found.id}`).update({ status: "cancelada", cancelledAt: now, updatedAt: now });
  return { ok: true };
});

// ── Lealtad: cálculo común ───────────────────────────────────────
async function calcLoyalty(slug, config, phone) {
  const key = normPhone(phone);
  if (key.length < 7) fail("invalid-argument", "TELEFONO_INVALIDO");
  const required = Number(config.loyalty_config?.required_stamps) || 10;
  const [citas, canjesSnap] = await Promise.all([
    todasLasCitas(slug),
    db().ref(`barberias/${slug}/canjes`).once("value"),
  ]);
  const canjes = listFrom(canjesSnap).filter((r) => normPhone(r.phone) === key);
  const completed = citas.filter((a) => String(a.status || "").trim().toLowerCase() === "completada" && normPhone(a.phone) === key);
  const approved = canjes.filter((r) => r.status === "aprobado");
  const pending = canjes.filter((r) => r.status === "pendiente");
  const redeemed = approved.reduce((s, r) => s + (Number(r.stamps_used) || required), 0);
  const latest = [...completed].sort((a, b) => String(b.createdAt || "").localeCompare(String(a.createdAt || "")))[0];
  return { required, completed, approved, pending, canjes, redeemed, latest, stamps: Math.max(0, completed.length - redeemed) };
}

function assertLoyalty(config) {
  const planOk = PLANS_WITH_LOYALTY.includes(config.plan || "premium");
  if (config.lealtad_activa === false || !planOk) fail("failed-precondition", "LEALTAD_NO_DISPONIBLE");
}

// ── 5. Ver sellos ────────────────────────────────────────────────
// Solo devuelve el primer nombre (saludo), nunca el teléfono ni otros datos.
exports.getLoyalty = onCall(OPTS, async (request) => {
  const { slug, phone } = request.data || {};
  const config = await loadShop(slug);
  assertLoyalty(config);
  const l = await calcLoyalty(slug, config, phone);
  if (l.completed.length === 0) {
    return { stamps: 0, client: null, totalSpent: 0, hasPending: false, redeemedCount: 0 };
  }
  return {
    stamps: l.stamps,
    client: String(l.latest.client || "").trim().split(/\s+/)[0] || null,
    totalSpent: l.completed.reduce((s, a) => s + (Number(a.service?.price) || 0), 0),
    hasPending: l.pending.length > 0,
    redeemedCount: l.approved.length,
  };
});

// ── 6. Pedir canje ───────────────────────────────────────────────
exports.requestRedemption = onCall(OPTS, async (request) => {
  const { slug, phone } = request.data || {};
  const config = await loadShop(slug);
  assertLoyalty(config);
  const l = await calcLoyalty(slug, config, phone);
  if (!l.latest || l.stamps < l.required) fail("failed-precondition", "SELLOS_INSUFICIENTES");
  if (l.pending.length > 0) fail("already-exists", "CANJE_PENDIENTE");
  const dayAgo = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
  if (l.canjes.filter((r) => r.createdAt && r.createdAt > dayAgo).length >= 3) fail("resource-exhausted", "DEMASIADAS_SOLICITUDES");

  await db().ref(`barberias/${slug}/canjes`).push({
    client: str(l.latest.client, 60),
    phone: str(l.latest.phone, 20),
    reward_requested: str(config.loyalty_config?.reward_name || "Corte gratis", 100),
    status: "pendiente",
    stamps_at_request: l.stamps,
    createdAt: new Date().toISOString(),
  });
  return { ok: true };
});

// ── 7. Resumen del panel multi-sucursal (/mi-grupo) ──────────────
// Requiere sesión. Devuelve SOLO métricas agregadas de las sucursales del
// grupo cuyo email_owner es el del usuario (o de cualquier grupo, si es
// fundador). Nunca nombres, teléfonos ni citas individuales.
const FOUNDER_UIDS = ["p8knfgFj1OXQkS6xKHSjtkPXEG43", "DFOJycimNmTyxBWVoMgESgXkP5p1"];

exports.getGroupSummary = onCall(OPTS, async (request) => {
  const email = String(request.auth?.token?.email || "").toLowerCase();
  if (!request.auth || !email) fail("unauthenticated", "Inicia sesión.");

  const gruposSnap = await db().ref("grupos").once("value");
  const mios = listFrom(gruposSnap).filter((g) =>
    String(g.email_owner || "").toLowerCase() === email || FOUNDER_UIDS.includes(request.auth.uid));
  const slugs = [...new Set(mios.flatMap((g) => Object.keys(g.slugs || {}).filter((s) => g.slugs[s])))]
    .filter((s) => /^[a-z0-9-]{1,50}$/.test(s));

  const today = todayStr();
  const month = today.slice(0, 7);
  const result = {};
  await Promise.all(slugs.map(async (slug) => {
    const citas = await todasLasCitas(slug);
    const ingreso = (c) => (Number(c.service?.price) || 0) + (Number(c.totalProductos) || 0);
    const completadas = citas.filter((c) => c.status === "completada");
    result[slug] = {
      citasHoy: citas.filter((c) => c.date === today && c.status !== "cancelada").length,
      pendientes: citas.filter((c) => c.status === "pendiente").length,
      citasTotal: citas.length,
      ingresosMes: completadas.filter((c) => String(c.date || "").startsWith(month)).reduce((s, c) => s + ingreso(c), 0),
      ingresosTotal: completadas.reduce((s, c) => s + ingreso(c), 0),
    };
  }));
  return { branches: result };
});
