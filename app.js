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

async function iniciar() {
  const resp = await fetch("matriz_3x4.json?v=" + Date.now(), { cache: "no-store" });
  config = await resp.json();
  renderizarMatriz();
  seleccionarPlanta("P1");
  conectarBroker();
}

function conectarBroker() {
  const badge = document.getElementById("badge-mqtt");
  const opciones = {
    clientId: "WebCNC_" + Math.random().toString(16).slice(2, 8),
    keepalive: 60
  };
  if (config.usuario) {
    opciones.username = config.usuario;
    opciones.password = config.password;
  }

  client = mqtt.connect(config.broker_wss, opciones);

  client.on("connect", () => {
    conectado = true;
    badge.textContent = "Conectado EMQX";
    badge.className = "badge online";
    setEstado("En espera de órdenes");
    client.subscribe(config.topic_status);
    enviarRaw("POS");
  });

  client.on("message", (_, payload) => {
    const msg = payload.toString().trim();
    if (msg.startsWith("POS:")) {
      const [x, y, z] = msg.replace("POS:", "").split(",").map(Number);
      posActual = { x, y, z };
      document.getElementById("lbl-coords").textContent = `X: ${x} | Y: ${y} | Z: ${z}`;
    } else if (["HOME_OK", "HOMEZ_OK", "GOTO_OK", "RIEGO_OK", "PLANTA_OK", "READY"].includes(msg)) {
      if (resolverAckActual && msg === ackEsperadoActual) {
        const res = resolverAckActual;
        resolverAckActual = null;
        res(true);
      }
    } else if (msg.startsWith("MSG:")) {
      setEstado(msg.replace("MSG:", ""));
    }
  });

  client.on("close", () => {
    conectado = false;
    badge.textContent = "Desconectado";
    badge.className = "badge offline";
  });
}

function enviarRaw(cmd) {
  if (conectado && client) client.publish(config.topic_cmd, cmd);
}

function enviarYEsperarAck(cmd, ackEsperado, timeoutMs = 90000) {
  return new Promise((resolve) => {
    if (cancelarCiclo) return resolve(false);
    ackEsperadoActual = ackEsperado;
    const timer = setTimeout(() => {
      resolverAckActual = null;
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

function encolarTarea(tarea) {
  if (!conectado) return alert("Aún no estás conectado al broker MQTT.");
  colaTareas.push(tarea);
  if (!procesando) procesarCola();
}

async function procesarCola() {
  procesando = true;
  while (colaTareas.length > 0) {
    const tarea = colaTareas.shift();
    const tipo = tarea[0];
    cancelarCiclo = false;

    if (tipo === "HOME") {
      setEstado("Ejecutando HOME rápido...");
      await enviarYEsperarAck("HOME", "HOME_OK", 60000);
      setEstado("HOME completado (0,0,0)");
    } else if (tipo === "HOMEZ") {
      setEstado("Subiendo Z a límite superior...");
      await enviarYEsperarAck("HOMEZ", "HOMEZ_OK", 30000);
      setEstado("Eje Z arriba en límite");
    } else if (tipo === "GOTO") {
      const [, x, y, z] = tarea;
      setEstado(`Moviendo a (${x}, ${y}, ${z})...`);
      await enviarYEsperarAck(`GOTO:${x},${y},${z}`, "GOTO_OK", 65000);
      setEstado("Posición alcanzada");
    } else if (tipo === "PLANTA") {
      const [, clave, regar] = tarea;
      await ejecutarSecuenciaPlanta(clave, regar);
    } else if (tipo === "BOMBA") {
      const ms = tarea[1];
      enviarRaw(`TIEMPO:${ms}`);
      await esperar(150);
      setEstado(`Probando bomba (${ms} ms)...`);
      await enviarYEsperarAck("BOMBA", "RIEGO_OK", ms + 10000);
      setEstado("Prueba de bomba finalizada");
    } else if (tipo === "CICLO") {
      const zigzag = [
        "P1", "P2", "P3", "P4",
        "P8", "P7", "P6", "P5",
        "P9", "P10", "P11", "P12",
        "P16", "P15", "P14", "P13"
      ];
      for (const clave of zigzag) {
        if (cancelarCiclo) break;
        const ok = await ejecutarSecuenciaPlanta(clave, true);
        if (!ok) {
          setEstado(`Ciclo detenido en ${clave}`);
          break;
        }
        await esperar(400);
      }
      if (!cancelarCiclo) {
        setEstado("Regresando a Origen (0,0,0)...");
        await enviarYEsperarAck("GOTO:0,0,0", "GOTO_OK", 65000);
        setEstado("Ciclo 4x4 completado");
      }
    }
  }
  procesando = false;
}

async function ejecutarSecuenciaPlanta(clave, regar) {
  const p = config.plantas[clave];
  seleccionarPlanta(clave);

  if (!regar) {
    const cmd = `GOTO:${p.x},${p.y},${p.z}`;
    setEstado(`Enviando ${clave}: ${cmd}`);
    const ok = await enviarYEsperarAck(cmd, "GOTO_OK", 65000);
    if (ok) setEstado(`Posicionado en ${clave}`);
    return ok;
  }

  const ms = Number(document.getElementById("inp-tiempo").value) || p.riego_ms;
  p.riego_ms = ms;
  const cmd = `PLANTA:${p.x},${p.y},${p.z},${ms}`;
  setEstado(`Enviando ${clave}: ${cmd}`);
  const ok = await enviarYEsperarAck(cmd, "PLANTA_OK", 90000 + ms);
  if (ok) setEstado(`${clave} regada y Z arriba en espera`);
  return ok;
}

function renderizarMatriz() {
  const cont = document.getElementById("grid-plantas");
  cont.innerHTML = "";
  Object.entries(config.plantas).forEach(([clave, p]) => {
    const div = document.createElement("div");
    div.id = "celda-" + clave;
    div.className = "celda";
    div.innerHTML = `<strong>${clave}</strong> [F${p.fila},C${p.col}]<br>X:${p.x} Y:${p.y}<br>Z:${p.z} | ${p.riego_ms}ms`;
    div.onclick = () => seleccionarPlanta(clave);
    cont.appendChild(div);
  });
}

function seleccionarPlanta(clave) {
  document.querySelectorAll(".celda").forEach((el) => el.classList.remove("activa"));
  celdaActiva = clave;
  const el = document.getElementById("celda-" + clave);
  if (el) el.classList.add("activa");
  const p = config.plantas[clave];
  document.getElementById("lbl-seleccion").textContent =
    `Seleccionada: ${clave} [Fila ${p.fila}, Col ${p.col}] → X:${p.x} | Y:${p.y} | Z:${p.z}`;
  document.getElementById("inp-tiempo").value = p.riego_ms;
}

function moverManual(eje, dir) {
  if (procesando) return;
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

function iniciarCicloZigzag() {
  if (confirm("¿Iniciar recorrido automático en zigzag por las 16 plantas?")) {
    encolarTarea(["CICLO"]);
  }
}

function paroEmergencia() {
  cancelarCiclo = true;
  colaTareas = [];
  if (resolverAckActual) { resolverAckActual(false); resolverAckActual = null; }
  enviarRaw("S");
  setEstado("¡PARO DE EMERGENCIA ACTIVADO!");
}

function descargarJsonActualizado() {
  config.plantas[celdaActiva].x = posActual.x;
  config.plantas[celdaActiva].y = posActual.y;
  config.plantas[celdaActiva].z = posActual.z;
  renderizarMatriz();
  seleccionarPlanta(celdaActiva);
  const blob = new Blob([JSON.stringify(config, null, 2)], { type: "application/json" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = "matriz_3x4.json";
  a.click();
}

function setEstado(txt) {
  document.getElementById("lbl-estado").textContent = txt;
}

iniciar();
