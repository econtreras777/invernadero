let config = null;
let client = null;
let conectado = false;
let celdaActiva = "P1";
let posActual = { x: 0, y: 0, z: 0 };

let topicCamImg = "";
let topicCamAi = "";

let colaTareas = [];
let procesando = false;
let cancelarCiclo = false;
let resolverAckActual = null;
let ackEsperadoActual = "";
let autoHomeEjecutadoAlConectar = false;

const plantasRegadas = new Set();
const ultimoRiegoPlanta = {};
let plantaEnCurso = null;

// Estado de cámara e IA
let modoOperacion = "MANUAL";
let mostrarCajasIA = true;
let mostrarRejillaCam = true;
let camModoGrid = "4x3";
let ultimasDetecciones = [];
let estadoIAPlantas = {};
let ultimoFrameMs = 0;
let timerAutonomo = null;

const PALABRAS_SECA = ["seca", "seco", "dry", "agua", "water", "sedienta"];

async function iniciar() {
  const chkConectar = document.getElementById("chk-home-conectar");
  chkConectar.checked = localStorage.getItem("autoHomeWeb") === "1";
  chkConectar.addEventListener("change", () => {
    localStorage.setItem("autoHomeWeb", chkConectar.checked ? "1" : "0");
    mostrarToast(chkConectar.checked ? "Auto-HOME al conectar activado" : "Auto-HOME al conectar desactivado");
  });

  document.getElementById("inp-tiempo").addEventListener("input", actualizarEtiquetaSegundos);
  window.addEventListener("resize", dibujarOverlayCamara);

  const camImg = document.getElementById("cam-feed");
  camImg.onload = dibujarOverlayCamara;

  setInterval(verificarEstadoCamara, 4000);

  try {
    const resp = await fetch("matriz_3x4.json?v=" + Date.now(), { cache: "no-store" });
    config = await resp.json();
    const baseTopic = config.topic_cmd.replace(/\/cmd$/, "");
    topicCamImg = baseTopic + "/cam/img";
    topicCamAi = baseTopic + "/cam/ai";

    renderizarMatriz();
    seleccionarPlanta("P1");
    conectarBroker();
  } catch (err) {
    setEstado("Error cargando matriz_3x4.json", "error");
    agregarLog("Error JSON: " + err.message, "err");
  }
}

function conectarBroker() {
  const badge = document.getElementById("badge-mqtt");
  const mqttText = document.getElementById("mqtt-text");
  const opciones = {
    clientId: "AgroCNC_" + Math.random().toString(16).slice(2, 8),
    keepalive: 60,
    reconnectPeriod: 3000
  };
  if (config.usuario) {
    opciones.username = config.usuario;
    opciones.password = config.password;
  }

  client = mqtt.connect(config.broker_wss, opciones);

  client.on("connect", () => {
    conectado = true;
    badge.className = "pill pill-online";
    mqttText.textContent = "EMQX Online";
    setEstado("Conectado y listo para operar", "idle");

    client.subscribe(config.topic_status);
    client.subscribe(topicCamImg);
    client.subscribe(topicCamAi);

    agregarLog("Conectado a EMQX + tópicos de cámara", "rx");
    enviarRaw("POS");

    if (document.getElementById("chk-home-conectar").checked && !autoHomeEjecutadoAlConectar) {
      autoHomeEjecutadoAlConectar = true;
      encolarTarea(["HOME"]);
    }
  });

  client.on("message", (topic, payload) => {
    if (topic === topicCamImg) {
      procesarImagenCamara(payload.toString());
      return;
    }
    if (topic === topicCamAi) {
      procesarDatosIA(payload.toString());
      return;
    }

    const msg = payload.toString().trim();
    agregarLog("← " + msg, "rx");

    if (msg.startsWith("POS:")) {
      const [x, y, z] = msg.replace("POS:", "").split(",").map(Number);
      if (!Number.isNaN(x)) {
        posActual = { x, y, z };
        document.getElementById("coord-x").textContent = x;
        document.getElementById("coord-y").textContent = y;
        document.getElementById("coord-z").textContent = z;
      }
    } else if (["HOME_OK", "HOMEZ_OK", "GOTO_OK", "RIEGO_OK", "PLANTA_OK", "READY"].includes(msg)) {
      if (resolverAckActual && msg === ackEsperadoActual) {
        const res = resolverAckActual;
        resolverAckActual = null;
        res(true);
      }
    } else if (msg.startsWith("MSG:")) {
      setEstado(msg.replace("MSG:", ""), procesando ? "busy" : "idle");
    }
  });

  client.on("close", () => {
    conectado = false;
    badge.className = "pill pill-offline";
    mqttText.textContent = "Desconectado";
    setEstado("Sin conexión con el broker MQTT", "error");
  });
}

/* ===== CÁMARA E IA ===== */

function procesarImagenCamara(dataUri) {
  if (!dataUri || !dataUri.startsWith("data:image")) return;
  const img = document.getElementById("cam-feed");
  const placeholder = document.getElementById("cam-placeholder");

  img.src = dataUri;
  img.classList.remove("hidden");
  placeholder.classList.add("hidden");

  ultimoFrameMs = Date.now();
  const badge = document.getElementById("cam-badge");
  badge.className = "pill pill-online";
  badge.innerHTML = '<span class="dot"></span>En vivo';

  const hora = new Date().toLocaleTimeString("es-MX", { hour12: false });
  document.getElementById("cam-meta").textContent =
    `Último fotograma: ${hora} · ${Math.round(dataUri.length / 1024)} KB · ${ultimasDetecciones.length} detecciones`;
}

function verificarEstadoCamara() {
  if (!ultimoFrameMs) return;
  if (Date.now() - ultimoFrameMs > 12000) {
    const badge = document.getElementById("cam-badge");
    badge.className = "pill pill-offline";
    badge.innerHTML = '<span class="dot"></span>En pausa';
  }
}

function esEtiquetaSeca(label) {
  const txt = String(label || "").toLowerCase();
  return PALABRAS_SECA.some((p) => txt.includes(p));
}

function procesarDatosIA(rawStr) {
  try {
    const data = JSON.parse(rawStr);
    ultimasDetecciones = Array.isArray(data.detections) ? data.detections : [];
    mapearDeteccionesAPlantas();
    renderizarTagsIA();
    dibujarOverlayCamara();
    renderizarMatriz();
  } catch (_) {}
}

function obtenerDimensionesFuente() {
  const img = document.getElementById("cam-feed");
  const w = img && img.naturalWidth ? img.naturalWidth : 1280;
  const h = img && img.naturalHeight ? img.naturalHeight : 720;
  return { w, h };
}

function mapearDeteccionesAPlantas() {
  const { w: srcW, h: srcH } = obtenerDimensionesFuente();
  const filasVisibles = camModoGrid === "4x3" ? 3 : 4;
  const nuevoMapa = {};

  ultimasDetecciones.forEach((d) => {
    const cx = Number(d.x) || 0;
    const cy = Number(d.y) || 0;
    const nx = cx <= 1 ? cx : cx / srcW;
    const ny = cy <= 1 ? cy : cy / srcH;

    const col = Math.max(0, Math.min(3, Math.floor(nx * 4)));
    const fila = Math.max(0, Math.min(filasVisibles - 1, Math.floor(ny * filasVisibles)));
    const clave = "P" + (fila * 4 + col + 1);

    const score = Number(d.score) > 1 ? Math.round(Number(d.score)) : Math.round((Number(d.score) || 0) * 100);
    const label = String(d.label || "obj");
    const seca = esEtiquetaSeca(label);

    if (!nuevoMapa[clave] || seca || score > nuevoMapa[clave].score) {
      nuevoMapa[clave] = { label, score, seca };
    }
  });

  estadoIAPlantas = nuevoMapa;
}

function renderizarTagsIA() {
  const box = document.getElementById("cam-tags");
  if (ultimasDetecciones.length === 0) {
    box.innerHTML = '<span class="tag-empty">Sin objetos detectados en el cuadro actual</span>';
    return;
  }
  box.innerHTML = ultimasDetecciones
    .map((d) => {
      const score = Number(d.score) > 1 ? Math.round(Number(d.score)) : Math.round((Number(d.score) || 0) * 100);
      const cls = esEtiquetaSeca(d.label) ? "tag-det dry" : "tag-det";
      return `<span class="${cls}">${d.label} (${score}%)</span>`;
    })
    .join("");
}

function dibujarOverlayCamara() {
  const img = document.getElementById("cam-feed");
  const canvas = document.getElementById("cam-overlay");
  if (!canvas || !img) return;

  const rect = canvas.getBoundingClientRect();
  canvas.width = Math.max(1, Math.round(rect.width));
  canvas.height = Math.max(1, Math.round(rect.height));

  const ctx = canvas.getContext("2d");
  ctx.clearRect(0, 0, canvas.width, canvas.height);

  if (img.classList.contains("hidden") || !img.naturalWidth) return;

  // Calcular área real pintada por object-fit: contain
  const imgRatio = img.naturalWidth / img.naturalHeight;
  const boxRatio = canvas.width / canvas.height;
  let drawW = canvas.width;
  let drawH = canvas.height;
  let offX = 0;
  let offY = 0;

  if (imgRatio > boxRatio) {
    drawH = canvas.width / imgRatio;
    offY = (canvas.height - drawH) / 2;
  } else {
    drawW = canvas.height * imgRatio;
    offX = (canvas.width - drawW) / 2;
  }

  // Rejilla de referencia 4x3 o 4x4
  if (mostrarRejillaCam) {
    const filas = camModoGrid === "4x3" ? 3 : 4;
    const cols = 4;
    const cw = drawW / cols;
    const ch = drawH / filas;

    ctx.strokeStyle = "rgba(148, 163, 184, 0.35)";
    ctx.lineWidth = 1;
    ctx.font = "600 12px 'JetBrains Mono', monospace";

    for (let f = 0; f < filas; f++) {
      for (let c = 0; c < cols; c++) {
        const x = offX + c * cw;
        const y = offY + f * ch;
        const clave = "P" + (f * 4 + c + 1);
        const ia = estadoIAPlantas[clave];

        if (ia && ia.seca) {
          ctx.fillStyle = "rgba(245, 158, 11, 0.16)";
          ctx.fillRect(x, y, cw, ch);
        }
        ctx.strokeRect(x, y, cw, ch);

        ctx.fillStyle = "rgba(15, 23, 42, 0.72)";
        ctx.fillRect(x + 4, y + 4, 34, 18);
        ctx.fillStyle = ia && ia.seca ? "#fde68a" : "#e2e8f0";
        ctx.fillText(clave, x + 8, y + 17);
      }
    }
  }

  // Cajas YOLO11n
  if (mostrarCajasIA && ultimasDetecciones.length > 0) {
    const sx = drawW / img.naturalWidth;
    const sy = drawH / img.naturalHeight;

    ultimasDetecciones.forEach((d) => {
      const rawX = Number(d.x) || 0;
      const rawY = Number(d.y) || 0;
      const rawW = Number(d.w) || 0;
      const rawH = Number(d.h) || 0;

      const bw = (rawW <= 1 ? rawW * img.naturalWidth : rawW) * sx;
      const bh = (rawH <= 1 ? rawH * img.naturalHeight : rawH) * sy;
      const cx = (rawX <= 1 ? rawX * img.naturalWidth : rawX) * sx;
      const cy = (rawY <= 1 ? rawY * img.naturalHeight : rawY) * sy;

      const x = Math.max(offX, offX + cx - bw / 2);
      const y = Math.max(offY, offY + cy - bh / 2);
      const score = Number(d.score) > 1 ? Math.round(Number(d.score)) : Math.round((Number(d.score) || 0) * 100);
      const texto = `${d.label || "obj"} ${score}%`;
      const seca = esEtiquetaSeca(d.label);

      ctx.strokeStyle = seca ? "#f59e0b" : "#10b981";
      ctx.lineWidth = 2;
      ctx.strokeRect(x, y, bw, bh);

      ctx.font = "600 12px 'JetBrains Mono', monospace";
      const tw = ctx.measureText(texto).width + 10;
      const ty = Math.max(offY, y - 20);
      ctx.fillStyle = seca ? "#f59e0b" : "#10b981";
      ctx.fillRect(x, ty, tw, 19);
      ctx.fillStyle = "#052e16";
      ctx.fillText(texto, x + 5, ty + 14);
    });
  }
}

function toggleCajasIA() {
  mostrarCajasIA = !mostrarCajasIA;
  document.getElementById("btn-toggle-boxes").classList.toggle("active-toggle", mostrarCajasIA);
  dibujarOverlayCamara();
}

function toggleRejillaCam() {
  mostrarRejillaCam = !mostrarRejillaCam;
  document.getElementById("btn-toggle-grid").classList.toggle("active-toggle", mostrarRejillaCam);
  dibujarOverlayCamara();
}

function cambiarEncuadreCamara() {
  camModoGrid = document.getElementById("sel-cam-grid").value;
  mapearDeteccionesAPlantas();
  dibujarOverlayCamara();
  renderizarMatriz();
}

/* ===== MODOS MANUAL / ASISTIDO / AUTÓNOMO ===== */

function cambiarModo(nuevoModo) {
  modoOperacion = nuevoModo;
  document.getElementById("lbl-modo-pill").textContent = nuevoModo;

  ["MANUAL", "ASISTIDO", "AUTONOMO"].forEach((m) => {
    document.getElementById("mode-" + m.toLowerCase()).classList.toggle("active", m === nuevoModo);
  });

  document.getElementById("panel-asistido").classList.toggle("hidden", nuevoModo !== "ASISTIDO");
  document.getElementById("panel-autonomo").classList.toggle("hidden", nuevoModo !== "AUTONOMO");

  const desc = document.getElementById("mode-desc");
  if (timerAutonomo) {
    clearInterval(timerAutonomo);
    timerAutonomo = null;
  }

  if (nuevoModo === "MANUAL") {
    desc.textContent = "Solo tú envías órdenes. La cámara muestra video y detecciones en tiempo real sin activar el riego.";
  } else if (nuevoModo === "ASISTIDO") {
    desc.textContent = "Lleva el cabezal a HOME para despejar la cámara, revisa qué macetas requieren agua y confirma el riego con un clic.";
  } else {
    desc.textContent = "Supervisión periódica activa. Si una maceta visible sale como seca fuera de bloqueo, se encola su riego automáticamente.";
    timerAutonomo = setInterval(evaluarCicloAutonomo, 60000);
    mostrarToast("Modo Autónomo activado");
  }
}

function obtenerSecasDisponibles(aplicarCooldown) {
  const maxVisible = camModoGrid === "4x3" ? 12 : 16;
  const cooldownMs = (Number(document.getElementById("inp-cooldown-h").value) || 6) * 3600000;
  const ahora = Date.now();
  const lista = [];

  for (let i = 1; i <= maxVisible; i++) {
    const clave = "P" + i;
    const ia = estadoIAPlantas[clave];
    if (ia && ia.seca) {
      const ult = ultimoRiegoPlanta[clave] || 0;
      if (!aplicarCooldown || ahora - ult >= cooldownMs) {
        lista.push(clave);
      }
    }
  }
  return lista;
}

async function escanearEnHome() {
  if (!conectado) return mostrarToast("Sin conexión MQTT", "warn");
  encolarTarea(["ESCANEO_HOME"]);
}

async function regarDetectadasSecas() {
  const secas = obtenerSecasDisponibles(false);
  if (secas.length === 0) {
    mostrarToast("La IA no detecta macetas marcadas como secas ahora", "warn");
    return;
  }
  const ok = await abrirModal(
    "Confirmar Riego Asistido",
    `Se regarán únicamente las macetas detectadas como secas: ${secas.join(", ")}.`
  );
  if (ok) {
    secas.forEach((clave) => encolarTarea(["PLANTA", clave, true]));
    encolarTarea(["GOTO", 0, 0, 0]);
  }
}

function evaluarCicloAutonomo() {
  if (modoOperacion !== "AUTONOMO" || !conectado || procesando || colaTareas.length > 0) return;
  const enHome = Math.abs(posActual.x) < 25 && Math.abs(posActual.y) < 25 && Math.abs(posActual.z) < 25;
  if (!enHome) return;

  const secas = obtenerSecasDisponibles(true);
  if (secas.length === 0) return;

  agregarLog(`Autónomo: regando ${secas.join(", ")}`, "tx");
  secas.forEach((clave) => encolarTarea(["PLANTA", clave, true]));
  encolarTarea(["GOTO", 0, 0, 0]);
}

/* ===== COMUNICACIÓN Y COLA CNC ===== */

function enviarRaw(cmd) {
  if (conectado && client) {
    client.publish(config.topic_cmd, cmd);
    agregarLog("→ " + cmd, "tx");
  }
}

function enviarYEsperarAck(cmd, ackEsperado, timeoutMs = 90000) {
  return new Promise((resolve) => {
    if (cancelarCiclo) return resolve(false);
    ackEsperadoActual = ackEsperado;
    const timer = setTimeout(() => {
      resolverAckActual = null;
      agregarLog(`Timeout esperando ${ackEsperado} para ${cmd}`, "err");
      resolve(false);
    }, timeoutMs);

    resolverAckActual = (ok) => {
      clearTimeout(timer);
      resolve(ok);
    };
    enviarRaw(cmd);
  });
}

const esperar = (ms) => new Promise((r) => setTimeout(r, ms));

function actualizarBadgeCola() {
  const badge = document.getElementById("queue-badge");
  if (colaTareas.length > 0) {
    badge.textContent = `Cola: ${colaTareas.length}`;
    badge.classList.remove("hidden");
  } else {
    badge.classList.add("hidden");
  }
}

function encolarTarea(tarea) {
  if (!conectado) {
    mostrarToast("Aún no estás conectado al broker MQTT.", "warn");
    return;
  }
  colaTareas.push(tarea);
  actualizarBadgeCola();
  if (!procesando) procesarCola();
}

async function procesarCola() {
  procesando = true;
  while (colaTareas.length > 0) {
    const tarea = colaTareas.shift();
    actualizarBadgeCola();
    const tipo = tarea[0];
    cancelarCiclo = false;

    if (tipo === "HOME") {
      setEstado("Recalibrando en HOME (0,0,0)...", "busy");
      const ok = await enviarYEsperarAck("HOME", "HOME_OK", 60000);
      setEstado(ok ? "Sistema calibrado en HOME (0,0,0)" : "No se recibió confirmación de HOME", ok ? "idle" : "error");
      if (ok) mostrarToast("Recalibración HOME completada");
    } else if (tipo === "ESCANEO_HOME") {
      setEstado("Despejando cabezal hacia HOME para escaneo IA...", "busy");
      const ok = await enviarYEsperarAck("HOME", "HOME_OK", 60000);
      if (ok) {
        setEstado("Esperando captura limpia de la reCamera...", "busy");
        await esperar(4000);
        const secas = obtenerSecasDisponibles(false);
        setEstado(
          secas.length > 0 ? `Escaneo listo · Secas detectadas: ${secas.join(", ")}` : "Escaneo listo · Sin macetas secas detectadas",
          "idle"
        );
        mostrarToast(secas.length > 0 ? `Detectadas secas: ${secas.join(", ")}` : "Escaneo completado");
      }
    } else if (tipo === "HOMEZ") {
      setEstado("Subiendo eje Z a límite superior...", "busy");
      const ok = await enviarYEsperarAck("HOMEZ", "HOMEZ_OK", 30000);
      setEstado(ok ? "Eje Z en posición segura" : "Error subiendo eje Z", ok ? "idle" : "error");
    } else if (tipo === "GOTO") {
      const [, x, y, z] = tarea;
      setEstado(`Desplazando a (${x}, ${y}, ${z})...`, "busy");
      const ok = await enviarYEsperarAck(`GOTO:${x},${y},${z}`, "GOTO_OK", 65000);
      setEstado(ok ? "Posición alcanzada" : "Tiempo excedido en desplazamiento", ok ? "idle" : "error");
    } else if (tipo === "PLANTA") {
      const [, clave, regar] = tarea;
      await ejecutarSecuenciaPlanta(clave, regar);
    } else if (tipo === "BOMBA") {
      const ms = tarea[1];
      enviarRaw(`TIEMPO:${ms}`);
      await esperar(150);
      setEstado(`Activando bomba (${(ms / 1000).toFixed(1)} s)...`, "busy");
      const ok = await enviarYEsperarAck("BOMBA", "RIEGO_OK", ms + 10000);
      setEstado(ok ? "Prueba de bomba finalizada" : "Sin respuesta de bomba", ok ? "idle" : "error");
    } else if (tipo === "CICLO") {
      const hacerHomeAntes = tarea[1];
      const zigzag = [
        "P1", "P2", "P3", "P4",
        "P8", "P7", "P6", "P5",
        "P9", "P10", "P11", "P12",
        "P16", "P15", "P14", "P13"
      ];

      plantasRegadas.clear();
      renderizarMatriz();
      mostrarProgreso(0, zigzag.length);

      if (hacerHomeAntes) {
        setEstado("Recalibrando HOME antes del ciclo...", "busy");
        const okHome = await enviarYEsperarAck("HOME", "HOME_OK", 60000);
        if (!okHome || cancelarCiclo) {
          ocultarProgreso();
          setEstado("Ciclo cancelado en HOME inicial", "error");
          continue;
        }
      }

      let completadas = 0;
      for (const clave of zigzag) {
        if (cancelarCiclo) break;
        const ok = await ejecutarSecuenciaPlanta(clave, true);
        if (!ok) {
          setEstado(`Ciclo detenido en ${clave}`, "error");
          break;
        }
        completadas++;
        mostrarProgreso(completadas, zigzag.length);
        await esperar(350);
      }

      if (!cancelarCiclo && completadas === zigzag.length) {
        setEstado("Regresando a Origen (0,0,0)...", "busy");
        await enviarYEsperarAck("GOTO:0,0,0", "GOTO_OK", 65000);
        setEstado("Ciclo completo 4×4 finalizado", "idle");
        mostrarToast("Las 16 plantas fueron regadas con éxito");
      }
      setTimeout(ocultarProgreso, 3500);
    }
  }
  procesando = false;
  actualizarBadgeCola();
}

async function ejecutarSecuenciaPlanta(clave, regar) {
  const p = config.plantas[clave];
  plantaEnCurso = clave;
  seleccionarPlanta(clave);
  renderizarMatriz();

  let ok = false;
  if (!regar) {
    const cmd = `GOTO:${p.x},${p.y},${p.z}`;
    setEstado(`Posicionando en ${clave}...`, "busy");
    ok = await enviarYEsperarAck(cmd, "GOTO_OK", 65000);
    setEstado(ok ? `Posicionado en ${clave}` : `Error posicionando en ${clave}`, ok ? "idle" : "error");
  } else {
    const ms = Number(document.getElementById("inp-tiempo").value) || p.riego_ms;
    p.riego_ms = ms;
    const cmd = `PLANTA:${p.x},${p.y},${p.z},${ms}`;
    setEstado(`Regando ${clave} (${(ms / 1000).toFixed(1)} s)...`, "busy");
    ok = await enviarYEsperarAck(cmd, "PLANTA_OK", 90000 + ms);
    if (ok) {
      plantasRegadas.add(clave);
      ultimoRiegoPlanta[clave] = Date.now();
      setEstado(`${clave} regada · Z arriba en espera`, "idle");
    } else {
      setEstado(`Sin confirmación en ${clave}`, "error");
    }
  }

  plantaEnCurso = null;
  renderizarMatriz();
  return ok;
}

function renderizarMatriz() {
  const cont = document.getElementById("grid-plantas");
  cont.innerHTML = "";
  const maxVisible = camModoGrid === "4x3" ? 12 : 16;

  Object.entries(config.plantas).forEach(([clave, p], idx) => {
    const div = document.createElement("button");
    div.type = "button";
    div.id = "celda-" + clave;
    div.className = "celda";

    const ia = estadoIAPlantas[clave];
    const fueraVista = idx + 1 > maxVisible;

    if (clave === celdaActiva) div.classList.add("activa");
    if (plantasRegadas.has(clave)) div.classList.add("regada");
    if (ia && ia.seca) div.classList.add("seca-ia");
    if (clave === plantaEnCurso) div.classList.add("en-curso");

    let badgeIA = "";
    if (fueraVista) {
      badgeIA = '<span class="celda-ai off">Fuera 4×3</span>';
    } else if (ia) {
      badgeIA = `<span class="celda-ai ${ia.seca ? "dry" : ""}">${ia.label} ${ia.score}%</span>`;
    }

    div.innerHTML = `
      <div class="celda-top">
        <span class="celda-id">${clave}</span>
        <span class="celda-rc">F${p.fila}·C${p.col}</span>
      </div>
      <div class="celda-coords">X:${p.x} Y:${p.y}</div>
      <div class="celda-meta">
        <span>Z:${p.z}</span>
        <span>${(p.riego_ms / 1000).toFixed(1)}s</span>
      </div>
      ${badgeIA}
    `;
    div.onclick = () => seleccionarPlanta(clave);
    cont.appendChild(div);
  });
}

function seleccionarPlanta(clave) {
  celdaActiva = clave;
  document.querySelectorAll(".celda").forEach((el) => el.classList.remove("activa"));
  const el = document.getElementById("celda-" + clave);
  if (el) el.classList.add("activa");

  const p = config.plantas[clave];
  document.getElementById("sel-clave").textContent = clave;
  document.getElementById("sel-pos-tag").textContent = `Fila ${p.fila} · Columna ${p.col}`;
  document.getElementById("sel-x").textContent = p.x;
  document.getElementById("sel-y").textContent = p.y;
  document.getElementById("sel-z").textContent = p.z;
  document.getElementById("inp-tiempo").value = p.riego_ms;
  actualizarEtiquetaSegundos();
}

function actualizarEtiquetaSegundos() {
  const ms = Number(document.getElementById("inp-tiempo").value) || 0;
  document.getElementById("lbl-tiempo-seg").textContent = (ms / 1000).toFixed(1) + " s";
}

function recalibrarHome() {
  encolarTarea(["HOME"]);
}

function moverManual(eje, dir) {
  if (!conectado) return mostrarToast("Sin conexión MQTT", "warn");
  if (procesando) return mostrarToast("Espera a que termine la operación actual", "warn");
  if (modoOperacion === "AUTONOMO") cambiarModo("MANUAL");
  const pasos = Number(document.getElementById("sel-pasos").value) * dir;
  enviarRaw(`M${eje}${pasos}`);
}

function probarBomba() {
  const ms = Number(document.getElementById("inp-tiempo").value) || 2500;
  encolarTarea(["BOMBA", ms]);
}

function irPlantaSeleccionada(regar) {
  encolarTarea(["PLANTA", celdaActiva, regar]);
}

async function iniciarCicloZigzag() {
  const hacerHome = document.getElementById("chk-home-ciclo").checked;
  const msg = hacerHome
    ? "Se ejecutará HOME de recalibración y luego el riego secuencial de las 16 plantas en zigzag."
    : "Se iniciará el riego secuencial de las 16 plantas desde la posición actual.";
  const confirmado = await abrirModal("Iniciar Ciclo Completo 4×4", msg);
  if (confirmado) {
    encolarTarea(["CICLO", hacerHome]);
  }
}

function paroEmergencia() {
  if (modoOperacion === "AUTONOMO") cambiarModo("MANUAL");
  cancelarCiclo = true;
  colaTareas = [];
  plantaEnCurso = null;
  actualizarBadgeCola();
  if (resolverAckActual) {
    resolverAckActual(false);
    resolverAckActual = null;
  }
  enviarRaw("S");
  ocultarProgreso();
  renderizarMatriz();
  setEstado("PARO DE EMERGENCIA ACTIVADO", "error");
  mostrarToast("Paro de emergencia enviado (S)", "error");
}

function descargarJsonActualizado() {
  const ms = Number(document.getElementById("inp-tiempo").value) || 2500;
  config.plantas[celdaActiva].x = posActual.x;
  config.plantas[celdaActiva].y = posActual.y;
  config.plantas[celdaActiva].z = posActual.z;
  config.plantas[celdaActiva].riego_ms = ms;
  renderizarMatriz();
  seleccionarPlanta(celdaActiva);

  const blob = new Blob([JSON.stringify(config, null, 2)], { type: "application/json" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = "matriz_3x4.json";
  a.click();
  mostrarToast(`Posición guardada en ${celdaActiva} y JSON descargado`);
}

function cambiarTab(nombre) {
  document.querySelectorAll(".tab").forEach((b) => {
    b.classList.toggle("active", b.dataset.tab === nombre);
  });
  document.querySelectorAll(".tab-panel").forEach((p) => {
    p.classList.toggle("active", p.id === "tab-" + nombre);
  });
}

function setEstado(txt, tipo = "idle") {
  document.getElementById("lbl-estado").textContent = txt;
  document.getElementById("status-dot").className = "status-dot " + tipo;
}

function mostrarProgreso(actual, total) {
  const wrap = document.getElementById("cycle-progress-wrap");
  const pct = Math.round((actual / total) * 100);
  wrap.classList.remove("hidden");
  document.getElementById("cycle-progress-text").textContent = `Ciclo automático: ${actual} / ${total} plantas`;
  document.getElementById("cycle-progress-pct").textContent = `${pct}%`;
  document.getElementById("cycle-progress-fill").style.width = `${pct}%`;
}

function ocultarProgreso() {
  document.getElementById("cycle-progress-wrap").classList.add("hidden");
}

function agregarLog(texto, tipo = "") {
  const box = document.getElementById("log-container");
  const hora = new Date().toLocaleTimeString("es-MX", { hour12: false });
  const line = document.createElement("div");
  line.className = "log-line " + tipo;
  line.innerHTML = `<span class="log-time">[${hora}]</span>${texto}`;
  box.appendChild(line);
  if (box.children.length > 120) box.removeChild(box.firstChild);
  box.scrollTop = box.scrollHeight;
}

function limpiarConsola() {
  document.getElementById("log-container").innerHTML = "";
}

function mostrarToast(texto, tipo = "ok") {
  const cont = document.getElementById("toast-container");
  const div = document.createElement("div");
  div.className = "toast " + tipo;
  div.textContent = texto;
  cont.appendChild(div);
  setTimeout(() => div.remove(), 3200);
}

function abrirModal(titulo, mensaje) {
  return new Promise((resolve) => {
    const overlay = document.getElementById("modal-overlay");
    document.getElementById("modal-title").textContent = titulo;
    document.getElementById("modal-body").textContent = mensaje;
    overlay.classList.remove("hidden");

    const cerrar = (val) => {
      overlay.classList.add("hidden");
      resolve(val);
    };
    document.getElementById("modal-confirm").onclick = () => cerrar(true);
    document.getElementById("modal-cancel").onclick = () => cerrar(false);
  });
}

iniciar();
