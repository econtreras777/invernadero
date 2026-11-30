let config = null;
let client = null;
let conectado = false;
let celdaActiva = "P1";
let posActual = { x: 0, y: 0, z: 0 };

let colaTareas = [];
let procesando = false;
let cancelarCiclo = false;
let resolverAckActual = null;
let ackEsperadoActual = "";
let autoHomeEjecutadoAlConectar = false;

const plantasRegadas = new Set();
let plantaEnCurso = null;

async function iniciar() {
  const chkConectar = document.getElementById("chk-home-conectar");
  chkConectar.checked = localStorage.getItem("autoHomeWeb") === "1";
  chkConectar.addEventListener("change", () => {
    localStorage.setItem("autoHomeWeb", chkConectar.checked ? "1" : "0");
    mostrarToast(
      chkConectar.checked
        ? "Auto-HOME al conectar activado"
        : "Auto-HOME al conectar desactivado"
    );
  });

  const inpTiempo = document.getElementById("inp-tiempo");
  inpTiempo.addEventListener("input", actualizarEtiquetaSegundos);

  try {
    const resp = await fetch("matriz_3x4.json?v=" + Date.now(), { cache: "no-store" });
    config = await resp.json();
    renderizarMatriz();
    seleccionarPlanta("P1");
    conectarBroker();
  } catch (err) {
    setEstado("Error cargando matriz_3x4.json", "error");
    agregarLog("Error al cargar configuración JSON: " + err.message, "err");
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
    agregarLog("Conectado a " + config.broker_wss, "rx");
    enviarRaw("POS");

    if (document.getElementById("chk-home-conectar").checked && !autoHomeEjecutadoAlConectar) {
      autoHomeEjecutadoAlConectar = true;
      encolarTarea(["HOME"]);
    }
  });

  client.on("message", (_, payload) => {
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
  Object.entries(config.plantas).forEach(([clave, p]) => {
    const div = document.createElement("button");
    div.type = "button";
    div.id = "celda-" + clave;
    div.className = "celda";
    if (clave === celdaActiva) div.classList.add("activa");
    if (plantasRegadas.has(clave)) div.classList.add("regada");
    if (clave === plantaEnCurso) div.classList.add("en-curso");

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
  const dot = document.getElementById("status-dot");
  dot.className = "status-dot " + tipo;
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
