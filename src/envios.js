const express = require('express');
const { consulta, transaccion } = require('./db');
const { error } = require('./auth');
const { generarGuia } = require('./esquema');
const { coordenadasEnvio } = require('./rutas-optimas');
const { leerImagen, guardarArchivo } = require('./archivos');
const { estimarEntrega } = require('./ml/pronosticos');
const { avisoDeEstado, enviarAvisos } = require('./push');

const rutasEnvios = express.Router();

// Flujo normal del envío. "pendiente" es el REGISTRADO de la ficha del proyecto final.
const ESTADOS = ['pendiente', 'recogido', 'en_transito', 'en_reparto', 'entregado'];
// Fuera del flujo: fallido lo registra el courier, reprogramado el operador y devuelto llega al tercer intento.
const ESTADOS_CERRADOS = ['entregado', 'devuelto'];
const MAX_INTENTOS = 3;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PESO_MAXIMO = 30000;

const numeroONulo = (valor) => (valor === null || valor === undefined ? null : Number(valor));

function aJson(fila) {
  return {
    id: fila.id,
    uuid: fila.uuid,
    numeroGuia: fila.numero_guia,
    ruta: fila.ruta,
    pesoKg: Number(fila.peso_kg),
    costoEnvio: Number(fila.costo_envio),
    estado: fila.estado,
    transportistaAsignado: fila.transportista_asignado,
    courierId: fila.courier_id ?? null,
    destinatarioNombre: fila.destinatario_nombre ?? null,
    destinatarioTelefono: fila.destinatario_telefono ?? null,
    destinatarioDireccion: fila.destinatario_direccion ?? null,
    montoContraentrega: Number(fila.monto_contraentrega ?? 0),
    // RF-R02: POR_PAGAR hasta que Banco Andino confirma el pago del envío con QR.
    pagoEstado: fila.pago_estado ?? 'NO_REQUERIDO',
    intentos: fila.intentos ?? 0,
    origenLatitud: numeroONulo(fila.origen_latitud),
    origenLongitud: numeroONulo(fila.origen_longitud),
    destinoLatitud: numeroONulo(fila.destino_latitud),
    destinoLongitud: numeroONulo(fila.destino_longitud),
    version: fila.version,
    actualizadoEn: fila.actualizado_en
  };
}

/** Operador y administrador ven y gestionan todos los envíos (App Admin). */
function esOperacion(req) {
  return req.usuario.rol === 'operador' || req.usuario.rol === 'administrador';
}

function esCourier(req) {
  return req.usuario.rol === 'courier';
}

/** Cliente: solo sus envíos. Courier: solo los que tiene asignados. Operación: todos. */
function puedeVer(req, envio) {
  if (esOperacion(req)) return true;
  if (esCourier(req)) return envio.courier_id === req.usuario.id;
  return envio.usuario_id === req.usuario.id;
}

/** Texto "Nombre · Placa" que guarda transportista_asignado, como en el parcial. */
function etiquetaCourier(courier) {
  return `${courier.nombre} · ${courier.placa}`;
}

/** Envíos que el courier todavía tiene en curso: cuentan para su capacidad de paradas. */
async function contarActivos(bd, courierId, excluirIds = []) {
  const { rows } = await bd.query(
    `SELECT COUNT(*)::int AS total FROM envios
     WHERE courier_id = $1 AND NOT eliminado AND estado <> ALL($2::text[]) AND id <> ALL($3::int[])`,
    [courierId, ESTADOS_CERRADOS, excluirIds]
  );
  return rows[0].total;
}

/**
 * El operador indica el courier por su id (App Admin nueva) o por el texto "Nombre · Placa"
 * (App Admin del parcial). En ambos casos debe ser un usuario con rol courier.
 */
async function resolverCourier(bd, { courierId, transportista }) {
  let resultado;
  if (courierId !== undefined && courierId !== null) {
    resultado = await bd.query("SELECT * FROM usuarios WHERE id = $1 AND rol = 'courier' AND activo", [Number(courierId)]);
  } else if (transportista) {
    resultado = await bd.query(
      "SELECT * FROM usuarios WHERE rol = 'courier' AND activo AND nombre || ' · ' || placa = $1",
      [String(transportista)]
    );
  } else {
    return null;
  }
  if (!resultado.rows[0]) {
    throw error(422, 'COURIER_INVALIDO', 'El transportista indicado no está registrado como courier.');
  }
  return resultado.rows[0];
}

/** RF-O01: máximo de paradas activas por courier (capacidad, 30 por defecto). */
async function validarCapacidad(bd, courier, nuevosIds) {
  const activos = await contarActivos(bd, courier.id, nuevosIds);
  if (activos + nuevosIds.length > courier.capacidad) {
    const libres = Math.max(courier.capacidad - activos, 0);
    throw error(
      422,
      'CAPACIDAD_EXCEDIDA',
      `${courier.nombre} ya tiene ${activos} de ${courier.capacidad} paradas: solo puede recibir ${libres} más.`
    );
  }
}

/** RN-06: cada cambio de estado queda con la hora real en que ocurrió. */
async function registrarEvento(bd, envioId, estado, usuarioId, fechaHora = new Date(), latitud = null, longitud = null) {
  await bd.query(
    `INSERT INTO eventos_envio (id, envio_id, estado, fecha_hora_evento, latitud, longitud, usuario_id)
     VALUES (gen_random_uuid(), $1, $2, $3, $4, $5, $6)`,
    [envioId, estado, fechaHora, latitud, longitud, usuarioId]
  );
}

function leerUuidOperacion(req) {
  const valor = req.body?.uuidOperacion || req.query.uuidOperacion || req.get('x-uuid-operacion');
  if (!valor || !UUID.test(valor)) {
    throw error(400, 'UUID_INVALIDO', 'Falta el identificador único (UUID) de la operación.');
  }
  return String(valor).toLowerCase();
}

function validarPeso(valor) {
  const peso = Number(valor);
  if (!Number.isFinite(peso)) {
    throw error(422, 'PESO_INVALIDO', 'El peso debe ser un número.');
  }
  if (peso <= 0) {
    throw error(422, 'PESO_INVALIDO', 'El peso debe ser mayor que 0 kg.');
  }
  if (peso > PESO_MAXIMO) {
    throw error(422, 'PESO_INVALIDO', 'El peso máximo por envío es 30 000 kg.');
  }
  return Math.round(peso * 100) / 100;
}

const MONTO_CONTRAENTREGA_MAXIMO = 10000;
const TELEFONO = /^9\d{8}$/;

/**
 * HU-R01: destinatario y monto contraentrega. Son opcionales para que la App Cliente del parcial
 * (que no los envía) siga registrando; si llegan, se validan. [actual] es la fila al editar.
 */
function leerDestinatario(body, actual = {}) {
  const texto = (valor, anterior) =>
    valor === undefined ? anterior ?? null : String(valor ?? '').trim() || null;

  const nombre = texto(body?.destinatarioNombre, actual.destinatario_nombre);
  const telefono = texto(body?.destinatarioTelefono, actual.destinatario_telefono);
  const direccion = texto(body?.destinatarioDireccion, actual.destinatario_direccion);
  const monto =
    body?.montoContraentrega === undefined || body?.montoContraentrega === null
      ? Number(actual.monto_contraentrega ?? 0)
      : Number(body.montoContraentrega);

  if (nombre && nombre.length > 80) {
    throw error(422, 'DESTINATARIO_INVALIDO', 'El nombre del destinatario admite hasta 80 caracteres.');
  }
  if (direccion && direccion.length > 160) {
    throw error(422, 'DESTINATARIO_INVALIDO', 'La dirección admite hasta 160 caracteres.');
  }
  if ((nombre && !direccion) || (direccion && !nombre)) {
    throw error(422, 'DESTINATARIO_INVALIDO', 'Indica el nombre y la dirección del destinatario.');
  }
  if (telefono && !TELEFONO.test(telefono)) {
    throw error(422, 'TELEFONO_INVALIDO', 'El celular del destinatario debe tener 9 dígitos y empezar con 9.');
  }
  if (!Number.isFinite(monto) || monto < 0) {
    throw error(422, 'MONTO_INVALIDO', 'El monto a cobrar no puede ser negativo.');
  }
  if (monto > MONTO_CONTRAENTREGA_MAXIMO) {
    throw error(422, 'MONTO_INVALIDO', 'El monto contraentrega máximo es S/ 10 000.');
  }
  // RN-02: el courier cobra en la puerta, así que necesita a quién y dónde cobrar.
  if (monto > 0 && !nombre) {
    throw error(422, 'DESTINATARIO_INVALIDO', 'Para cobrar contraentrega indica el destinatario.');
  }
  return { nombre, telefono, direccion, monto: Math.round(monto * 100) / 100 };
}

async function buscarRuta(bd, nombre) {
  const { rows } = await bd.query('SELECT * FROM rutas WHERE nombre = $1 AND activa', [String(nombre || '')]);
  if (!rows[0]) {
    throw error(422, 'RUTA_INVALIDA', 'La ruta seleccionada no existe o no está activa.');
  }
  return rows[0];
}

function calcularCosto(pesoKg, ruta) {
  return Math.round(pesoKg * Number(ruta.tarifa_por_kg) * 100) / 100;
}

/**
 * RF15: ejecuta una escritura una sola vez por UUID de operación.
 * Si el mismo UUID llega de nuevo (reintento), devuelve la respuesta guardada sin repetir el cambio.
 */
async function ejecutarUnaVez(req, res, next, tipo, fn) {
  try {
    const uuidOperacion = leerUuidOperacion(req);
    const resultado = await transaccion(async (bd) => {
      // Dos reintentos simultáneos del mismo UUID esperan aquí en vez de duplicar.
      await bd.query('SELECT pg_advisory_xact_lock(hashtext($1))', [uuidOperacion]);

      const previa = await bd.query(
        'SELECT estado_http, respuesta FROM operaciones_procesadas WHERE uuid_operacion = $1',
        [uuidOperacion]
      );
      if (previa.rows[0]) {
        return { estado: previa.rows[0].estado_http, cuerpo: { ...previa.rows[0].respuesta, duplicado: true } };
      }

      const { estado, cuerpo, idEnvio, avisos } = await fn(bd);
      await bd.query(
        `INSERT INTO operaciones_procesadas (uuid_operacion, usuario_id, tipo, id_envio, estado_http, respuesta)
         VALUES ($1, $2, $3, $4, $5, $6)`,
        [uuidOperacion, req.usuario.id, tipo, idEnvio || null, estado, JSON.stringify(cuerpo)]
      );
      return { estado, cuerpo, avisos };
    });
    // Notificaciones push al remitente: solo después de guardar (si la transacción falla, no se avisa nada).
    // Un reintento con el mismo UUID devuelve la respuesta guardada y no vuelve a avisar.
    await enviarAvisos(resultado.avisos);
    res.status(resultado.estado).json(resultado.cuerpo);
  } catch (e) {
    next(e);
  }
}

/** Busca el envío bloqueándolo para la transacción y comprueba que el usuario pueda verlo. */
async function obtenerParaEditar(bd, req) {
  const id = Number(req.params.id);
  if (!Number.isInteger(id)) {
    throw error(400, 'ID_INVALIDO', 'El identificador del envío no es válido.');
  }
  const { rows } = await bd.query('SELECT * FROM envios WHERE id = $1 FOR UPDATE', [id]);
  const envio = rows[0];
  if (!envio) {
    throw error(404, 'NO_ENCONTRADO', 'El envío no existe en el servidor.');
  }
  if (!puedeVer(req, envio)) {
    throw error(403, 'SIN_PERMISO', 'Este envío pertenece a otro cliente.');
  }
  return envio;
}

/** Conflicto: el servidor rechaza el cambio y devuelve cómo está el envío realmente. */
function conflicto(codigo, mensaje, envio) {
  const e = error(409, codigo, mensaje);
  e.extra = { envio: aJson(envio) };
  return e;
}

const ETIQUETAS = {
  pendiente: 'pendiente de recojo',
  recogido: 'recogido',
  en_transito: 'en tránsito',
  en_reparto: 'en reparto',
  entregado: 'entregado',
  fallido: 'con entrega fallida',
  reprogramado: 'reprogramado',
  devuelto: 'devuelto al remitente'
};

/** Un envío reprogramado vuelve a salir a reparto: cuenta como "en tránsito" para no retroceder. */
function posicion(estado) {
  return estado === 'reprogramado' ? ESTADOS.indexOf('en_transito') : ESTADOS.indexOf(estado);
}

/**
 * Reglas del operador al cambiar estado y transportista (RF08 y RF09 del parcial).
 * Son las mismas que aplica la App Admin antes de guardar; el servidor las repite
 * porque un cambio hecho sin conexión puede llegar cuando el envío ya avanzó.
 */
function validarCambioAdministrador(envio, estado, transportista) {
  // Fallido y reprogramado no se eligen aquí, pero se mantienen si solo cambia el courier.
  if (!ESTADOS.includes(estado) && estado !== envio.estado) {
    throw error(422, 'ESTADO_INVALIDO', 'El estado indicado no existe.');
  }
  if (envio.estado === 'entregado') {
    throw conflicto(
      'ENVIO_CERRADO',
      'El envío ya fue entregado: su estado y transportista no se pueden cambiar.',
      envio
    );
  }
  if (envio.estado === 'devuelto') {
    throw conflicto(
      'ENVIO_CERRADO',
      'El envío fue devuelto al remitente tras 3 intentos fallidos: ya no se puede cambiar.',
      envio
    );
  }
  if (envio.estado === 'fallido' && estado !== 'fallido') {
    throw conflicto(
      'ENTREGA_FALLIDA',
      'La entrega falló: reprográmala antes de cambiar el estado.',
      envio
    );
  }
  if (posicion(estado) < posicion(envio.estado)) {
    throw conflicto(
      'ESTADO_NO_RETROCEDE',
      `El estado solo puede avanzar: el envío ya está ${ETIQUETAS[envio.estado]}.`,
      envio
    );
  }
  if (estado !== 'pendiente' && !transportista) {
    throw error(422, 'SIN_TRANSPORTISTA', 'Asigna un transportista antes de cambiar el estado.');
  }
}

/**
 * GET /api/envios → cliente: sus envíos; courier: los asignados; operación: todos.
 * Filtros: ?estado=, ?ruta=, ?zona= y ?courierId= (este último, solo operación).
 */
rutasEnvios.get('/', async (req, res, next) => {
  try {
    const condiciones = ['NOT eliminado'];
    const parametros = [];
    if (esCourier(req)) {
      parametros.push(req.usuario.id);
      condiciones.push(`courier_id = $${parametros.length}`);
    } else if (!esOperacion(req)) {
      parametros.push(req.usuario.id);
      condiciones.push(`usuario_id = $${parametros.length}`);
    } else if (req.query.courierId) {
      parametros.push(Number(req.query.courierId));
      condiciones.push(`courier_id = $${parametros.length}`);
    }
    if (req.query.zona) {
      parametros.push(String(req.query.zona));
      condiciones.push(`ruta IN (SELECT nombre FROM rutas WHERE zona = $${parametros.length})`);
    }
    if (req.query.estado) {
      parametros.push(String(req.query.estado));
      condiciones.push(`estado = $${parametros.length}`);
    }
    if (req.query.ruta) {
      parametros.push(String(req.query.ruta));
      condiciones.push(`ruta = $${parametros.length}`);
    }
    const { rows } = await consulta(
      `SELECT * FROM envios WHERE ${condiciones.join(' AND ')} ORDER BY id DESC`,
      parametros
    );
    res.json({ datos: rows.map(aJson), servidorAhora: new Date().toISOString() });
  } catch (e) {
    next(e);
  }
});

/**
 * GET /api/envios/:id → el envío.
 * GET /api/envios/:guia (por ejemplo RLP-26-300025-0) → seguimiento (HU-R02): el envío, sus eventos
 * con hora y lugar, los intentos fallidos y la prueba de entrega (foto, firma, quién recibió y hora).
 */
rutasEnvios.get('/:id', async (req, res, next) => {
  try {
    const parametro = String(req.params.id);
    const porGuia = !/^\d+$/.test(parametro);
    const { rows } = porGuia
      ? await consulta('SELECT * FROM envios WHERE numero_guia = $1 AND NOT eliminado', [parametro.trim().toUpperCase()])
      : await consulta('SELECT * FROM envios WHERE id = $1 AND NOT eliminado', [Number(parametro)]);
    const envio = rows[0];
    if (!envio) {
      throw error(404, 'NO_ENCONTRADO', porGuia ? 'No existe un envío con esa guía.' : 'El envío no existe en el servidor.');
    }
    if (!puedeVer(req, envio)) {
      throw error(403, 'SIN_PERMISO', 'Este envío pertenece a otro cliente.');
    }
    if (!porGuia) {
      return res.json(aJson(envio));
    }

    const [eventos, intentos, evidencia, avisos] = await Promise.all([
      consulta(
        `SELECT estado, fecha_hora_evento, latitud, longitud FROM eventos_envio
         WHERE envio_id = $1 ORDER BY fecha_hora_evento, registrado_en`,
        [envio.id]
      ),
      consulta(
        'SELECT numero, motivo, foto_url, fecha FROM intentos_fallidos WHERE envio_id = $1 ORDER BY numero',
        [envio.id]
      ),
      consulta(
        'SELECT foto_url, firma_url, recibe_nombre, recibe_dni, fecha_hora, latitud, longitud FROM evidencias WHERE envio_id = $1',
        [envio.id]
      ),
      consulta('SELECT motivo, canal, destino, mensaje, enviado_en FROM avisos WHERE envio_id = $1 ORDER BY enviado_en', [
        envio.id
      ])
    ]);
    const coordenada = (v) => (v === null || v === undefined ? null : Number(v));
    const prueba = evidencia.rows[0];

    res.json({
      envio: aJson(envio),
      registradoEn: envio.creado_en,
      // ML-02 "Fecha estimada para el remitente": solo mientras el envío no se cierra.
      estimacion: ESTADOS_CERRADOS.includes(envio.estado) ? null : estimarEntrega(envio),
      eventos: eventos.rows.map((e) => ({
        estado: e.estado,
        fechaHora: e.fecha_hora_evento,
        latitud: coordenada(e.latitud),
        longitud: coordenada(e.longitud)
      })),
      intentosFallidos: intentos.rows.map((i) => ({
        numero: i.numero,
        motivo: i.motivo,
        fotoUrl: i.foto_url,
        fecha: i.fecha
      })),
      // RF-C07: avisos enviados al destinatario (SMS simulado, celular enmascarado).
      avisos: avisos.rows.map((a) => ({
        motivo: a.motivo,
        canal: a.canal,
        destino: a.destino,
        mensaje: a.mensaje,
        enviadoEn: a.enviado_en
      })),
      // Ética del caso: el DNI de quien recibe no se comparte completo con el remitente.
      pruebaEntrega: prueba
        ? {
            fotoUrl: prueba.foto_url,
            firmaUrl: prueba.firma_url,
            recibeNombre: prueba.recibe_nombre,
            recibeDni: esOperacion(req) ? prueba.recibe_dni : `****${String(prueba.recibe_dni).slice(-4)}`,
            fechaHora: prueba.fecha_hora,
            latitud: coordenada(prueba.latitud),
            longitud: coordenada(prueba.longitud)
          }
        : null
    });
  } catch (e) {
    next(e);
  }
});

/** POST /api/envios → registra un envío del cliente. Cuerpo: uuidOperacion, uuid, numeroGuia, ruta, pesoKg */
rutasEnvios.post('/', (req, res, next) => {
  ejecutarUnaVez(req, res, next, 'CREAR', async (bd) => {
    if (req.usuario.rol !== 'cliente') {
      throw error(403, 'SIN_PERMISO', 'Solo los clientes registran envíos.');
    }
    const uuid = String(req.body?.uuid || '').toLowerCase();
    if (!UUID.test(uuid)) {
      throw error(400, 'UUID_INVALIDO', 'Falta el identificador único (UUID) del envío.');
    }

    // El mismo envío ya llegó en otra operación: se devuelve tal cual, sin duplicarlo.
    const existente = await bd.query('SELECT * FROM envios WHERE uuid = $1', [uuid]);
    if (existente.rows[0]) {
      return { estado: 200, cuerpo: aJson(existente.rows[0]), idEnvio: existente.rows[0].id };
    }

    const pesoKg = validarPeso(req.body?.pesoKg);
    const ruta = await buscarRuta(bd, req.body?.ruta);
    const destinatario = leerDestinatario(req.body);

    // La guía que generó la app se respeta si está libre; si otro envío ya la usa,
    // el servidor asigna una nueva a partir de su propio correlativo.
    const guiaPropuesta = String(req.body?.numeroGuia || '').trim().toUpperCase();
    const ocupada = guiaPropuesta
      ? (await bd.query('SELECT 1 FROM envios WHERE numero_guia = $1', [guiaPropuesta])).rows.length > 0
      : true;
    const guiaTemporal = ocupada ? `TMP-${uuid}` : guiaPropuesta;

    // Ubicación simulada de recojo y entrega (ML-04 ordena las paradas con estas coordenadas).
    const { origen, destino } = coordenadasEnvio(uuid, ruta.nombre, ruta.region);
    const insertado = await bd.query(
      `INSERT INTO envios (uuid, numero_guia, ruta, peso_kg, costo_envio, usuario_id,
                           destinatario_nombre, destinatario_telefono, destinatario_direccion, monto_contraentrega,
                           origen_latitud, origen_longitud, destino_latitud, destino_longitud, pago_estado)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, 'POR_PAGAR') RETURNING *`,
      [
        uuid,
        guiaTemporal,
        ruta.nombre,
        pesoKg,
        calcularCosto(pesoKg, ruta),
        req.usuario.id,
        destinatario.nombre,
        destinatario.telefono,
        destinatario.direccion,
        destinatario.monto,
        origen.latitud,
        origen.longitud,
        destino.latitud,
        destino.longitud
      ]
    );
    let envio = insertado.rows[0];
    // Primer evento de la línea de tiempo del seguimiento (HU-R02).
    await registrarEvento(bd, envio.id, 'pendiente', req.usuario.id);

    if (ocupada) {
      const corregido = await bd.query(
        'UPDATE envios SET numero_guia = $1 WHERE id = $2 RETURNING *',
        [generarGuia(500000 + envio.id), envio.id]
      );
      envio = corregido.rows[0];
    }

    return { estado: 201, cuerpo: aJson(envio), idEnvio: envio.id };
  });
});

/** Rechaza el cambio si la app lo hizo sobre una versión que ya no es la del servidor. */
function validarVersion(req, envio) {
  const versionCliente = Number(req.body?.version);
  if (Number.isInteger(versionCliente) && versionCliente !== envio.version) {
    throw conflicto(
      'VERSION_DESACTUALIZADA',
      'El envío cambió en el servidor después de tu última sincronización.',
      envio
    );
  }
}

/**
 * PUT /api/envios/:id
 * Cliente: cambia ruta y peso de un envío propio que sigue pendiente.
 * Operador y administrador: cambian estado y courier (courierId, o transportistaAsignado como en el parcial).
 */
rutasEnvios.put('/:id', (req, res, next) => {
  ejecutarUnaVez(req, res, next, 'ACTUALIZAR', async (bd) => {
    if (esCourier(req)) {
      throw error(403, 'SIN_PERMISO', 'El courier registra recojos y entregas desde su propia app.');
    }
    const envio = await obtenerParaEditar(bd, req);
    if (envio.eliminado) {
      throw error(404, 'NO_ENCONTRADO', 'El envío fue eliminado en el servidor.');
    }
    validarVersion(req, envio);

    let actualizado;
    if (esOperacion(req)) {
      const estado = req.body?.estado ?? envio.estado;
      const cambiaCourier = req.body?.courierId !== undefined || req.body?.transportistaAsignado !== undefined;
      const courier = cambiaCourier
        ? await resolverCourier(bd, { courierId: req.body?.courierId, transportista: req.body?.transportistaAsignado })
        : envio.courier_id
          ? (await bd.query('SELECT * FROM usuarios WHERE id = $1', [envio.courier_id])).rows[0]
          : null;

      // Un transportista escrito en el parcial que no es courier se conserva hasta que lo reasignen.
      const etiqueta = courier ? etiquetaCourier(courier) : cambiaCourier ? null : envio.transportista_asignado;
      validarCambioAdministrador(envio, estado, etiqueta);
      if (courier && courier.id !== envio.courier_id) {
        // RF-R02: no se asigna un envío cuyo costo todavía no pagó el remitente.
        if (envio.pago_estado === 'POR_PAGAR') {
          throw conflicto('ENVIO_SIN_PAGO', `La guía ${envio.numero_guia} todavía no está pagada: el remitente debe pagarla con QR.`, envio);
        }
        await validarCapacidad(bd, courier, [envio.id]);
      }

      actualizado = await bd.query(
        `UPDATE envios SET estado = $1, courier_id = $2, transportista_asignado = $3,
                version = version + 1, actualizado_en = NOW()
         WHERE id = $4 RETURNING *`,
        [estado, courier ? courier.id : null, etiqueta, envio.id]
      );
      if (estado !== envio.estado) {
        await registrarEvento(bd, envio.id, estado, req.usuario.id);
      }
    } else {
      if (envio.estado !== 'pendiente') {
        throw conflicto(
          'ENVIO_NO_EDITABLE',
          'La carga ya fue recogida: el envío no se puede modificar.',
          envio
        );
      }
      const pesoKg = validarPeso(req.body?.pesoKg ?? envio.peso_kg);
      const ruta = await buscarRuta(bd, req.body?.ruta ?? envio.ruta);
      // Lo que no llegue en el cuerpo se conserva (la App Cliente del parcial solo envía ruta y peso).
      const destinatario = leerDestinatario(req.body, envio);
      const { origen, destino } = coordenadasEnvio(envio.uuid, ruta.nombre, ruta.region);
      actualizado = await bd.query(
        `UPDATE envios SET ruta = $1, peso_kg = $2, costo_envio = $3,
                destinatario_nombre = $4, destinatario_telefono = $5, destinatario_direccion = $6,
                monto_contraentrega = $7, origen_latitud = $8, origen_longitud = $9,
                destino_latitud = $10, destino_longitud = $11, version = version + 1, actualizado_en = NOW()
         WHERE id = $12 RETURNING *`,
        [
          ruta.nombre,
          pesoKg,
          calcularCosto(pesoKg, ruta),
          destinatario.nombre,
          destinatario.telefono,
          destinatario.direccion,
          destinatario.monto,
          origen.latitud,
          origen.longitud,
          destino.latitud,
          destino.longitud,
          envio.id
        ]
      );
    }

    return { estado: 200, cuerpo: aJson(actualizado.rows[0]), idEnvio: envio.id };
  });
});

/** DELETE /api/envios/:id?uuidOperacion=…&version=… → solo envíos pendientes. */
rutasEnvios.delete('/:id', (req, res, next) => {
  ejecutarUnaVez(req, res, next, 'ELIMINAR', async (bd) => {
    if (esCourier(req)) {
      throw error(403, 'SIN_PERMISO', 'El courier no puede eliminar envíos.');
    }
    const envio = await obtenerParaEditar(bd, req);
    if (envio.eliminado) {
      return { estado: 200, cuerpo: { id: envio.id, eliminado: true }, idEnvio: envio.id };
    }
    if (envio.estado !== 'pendiente') {
      throw conflicto(
        'ENVIO_NO_EDITABLE',
        'La carga ya fue recogida: el envío no se puede eliminar.',
        envio
      );
    }
    await bd.query(
      'UPDATE envios SET eliminado = TRUE, version = version + 1, actualizado_en = NOW() WHERE id = $1',
      [envio.id]
    );
    return { estado: 200, cuerpo: { id: envio.id, eliminado: true }, idEnvio: envio.id };
  });
});

const MOTIVOS_FALLA = ['ausente', 'direccion_errada', 'rechazado', 'zona_inaccesible'];

const TEXTO_MOTIVO = {
  ausente: 'no encontramos a nadie en la dirección',
  direccion_errada: 'la dirección no es correcta',
  rechazado: 'el paquete fue rechazado',
  zona_inaccesible: 'no se pudo llegar a la zona'
};

/** Celular enmascarado para mostrarlo en el seguimiento: *****4321. */
function enmascararCelular(celular) {
  const digitos = String(celular || '').replace(/\D/g, '');
  return digitos.length >= 4 ? `*****${digitos.slice(-4)}` : '*****';
}

/**
 * RF-C07 / HU-C05: tras una entrega fallida se avisa al destinatario para reprogramar.
 * El SMS es simulado (todos los datos del proyecto lo son): se registra el mensaje enviado.
 * Sin celular registrado no hay a quién avisar y se devuelve null.
 */
function mensajeAvisoFallida(envio, motivo, devuelto) {
  if (!envio.destinatario_telefono) return null;
  const texto = devuelto
    ? `RutaLog: tu envío ${envio.numero_guia} no pudo entregarse tras ${MAX_INTENTOS} intentos (${TEXTO_MOTIVO[motivo]}) y vuelve al remitente.`
    : `RutaLog: hoy no pudimos entregar tu envío ${envio.numero_guia} porque ${TEXTO_MOTIVO[motivo]}. ` +
      'Responde este mensaje para reprogramar la entrega o corregir la dirección.';
  return {
    motivo: devuelto ? 'devolucion' : 'entrega_fallida',
    canal: 'sms',
    destino: enmascararCelular(envio.destinatario_telefono),
    mensaje: texto
  };
}

const TOLERANCIA_RELOJ_MS = 5 * 60 * 1000;

/**
 * Hora real del evento enviada por la app (RN-06). No puede estar en el futuro ni ser anterior
 * al registro del envío [envio] (se toleran 5 minutos de diferencia entre relojes).
 */
function leerFechaEvento(valor, envio = null) {
  if (valor === undefined || valor === null || valor === '') return new Date();
  const fecha = new Date(valor);
  if (Number.isNaN(fecha.getTime())) {
    throw error(422, 'FECHA_INVALIDA', 'La fecha y hora del evento no son válidas.');
  }
  if (fecha.getTime() > Date.now() + TOLERANCIA_RELOJ_MS) {
    throw error(422, 'FECHA_INVALIDA', 'La fecha del evento no puede estar en el futuro.');
  }
  if (envio?.creado_en && fecha.getTime() < new Date(envio.creado_en).getTime() - TOLERANCIA_RELOJ_MS) {
    throw error(422, 'FECHA_INVALIDA', 'La fecha del evento es anterior al registro del envío: revisa la hora del teléfono.');
  }
  return fecha;
}

/** GPS del teléfono del courier. Es opcional (sin señal de GPS se registra igual), pero si llega se valida. */
function leerUbicacion(body) {
  const lat = body?.latitud;
  const lon = body?.longitud;
  if (lat === undefined || lat === null || lon === undefined || lon === null) {
    return { latitud: null, longitud: null };
  }
  const latitud = Number(lat);
  const longitud = Number(lon);
  if (!Number.isFinite(latitud) || !Number.isFinite(longitud) || Math.abs(latitud) > 90 || Math.abs(longitud) > 180) {
    throw error(422, 'UBICACION_INVALIDA', 'La ubicación GPS no es válida.');
  }
  return { latitud, longitud };
}

/**
 * POST /api/envios/:id/fallido (courier, RF-C07 / HU-C05)
 * Cuerpo: uuidOperacion, motivo, foto (fachada, JPEG en base64), fechaHora, latitud, longitud.
 * RN-05: al tercer intento el envío pasa a DEVUELTO.
 */
rutasEnvios.post('/:id/fallido', (req, res, next) => {
  ejecutarUnaVez(req, res, next, 'FALLIDO', async (bd) => {
    if (!esCourier(req)) {
      throw error(403, 'SIN_PERMISO', 'Solo el courier asignado registra una entrega fallida.');
    }
    const envio = await obtenerParaEditar(bd, req);
    if (envio.estado !== 'en_reparto' && envio.estado !== 'reprogramado') {
      throw conflicto(
        'ESTADO_NO_PERMITE',
        `Solo se registra una entrega fallida si el envío está en reparto; ahora está ${ETIQUETAS[envio.estado]}.`,
        envio
      );
    }
    const motivo = String(req.body?.motivo || '');
    if (!MOTIVOS_FALLA.includes(motivo)) {
      throw error(422, 'MOTIVO_INVALIDO', 'Elige el motivo: ausente, dirección errada, rechazado o zona inaccesible.');
    }
    const fecha = leerFechaEvento(req.body?.fechaHora, envio);
    const { latitud, longitud } = leerUbicacion(req.body);
    // HU-C05: la foto de la fachada es la evidencia de que el courier estuvo en la dirección.
    const fachada = leerImagen(req.body?.foto, 'fachada', { nombre: 'la foto de la fachada' });

    const numero = envio.intentos + 1;
    const estado = numero >= MAX_INTENTOS ? 'devuelto' : 'fallido';
    const fotoUrl = await guardarArchivo(bd, envio.id, 'fachada', fachada, req.usuario.id);
    await bd.query(
      `INSERT INTO intentos_fallidos (envio_id, numero, motivo, foto_url, fecha, courier_id)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [envio.id, numero, motivo, fotoUrl, fecha, req.usuario.id]
    );
    const actualizado = await bd.query(
      `UPDATE envios SET estado = $1, intentos = $2, version = version + 1, actualizado_en = NOW()
       WHERE id = $3 RETURNING *`,
      [estado, numero, envio.id]
    );
    await registrarEvento(bd, envio.id, 'fallido', req.usuario.id, fecha, latitud, longitud);
    if (estado === 'devuelto') {
      await registrarEvento(bd, envio.id, 'devuelto', req.usuario.id, fecha, latitud, longitud);
    }
    const aviso = mensajeAvisoFallida(envio, motivo, estado === 'devuelto');
    if (aviso) {
      await bd.query(
        'INSERT INTO avisos (envio_id, motivo, canal, destino, mensaje) VALUES ($1, $2, $3, $4, $5)',
        [envio.id, aviso.motivo, aviso.canal, aviso.destino, aviso.mensaje]
      );
    }
    return {
      estado: 201,
      cuerpo: { ...aJson(actualizado.rows[0]), avisoDestinatario: aviso ? { canal: aviso.canal, destino: aviso.destino } : null },
      idEnvio: envio.id,
      // Push al remitente: no se pudo entregar (o vuelve a él al tercer intento).
      avisos: [avisoDeEstado(envio, estado === 'devuelto' ? 'devuelto' : 'fallido', { fecha, motivo, intento: numero })]
    };
  });
});

/**
 * POST /api/envios/:id/reprogramar (operador o administrador)
 * Cuerpo: uuidOperacion, version y, si se quiere cambiar, courierId.
 */
rutasEnvios.post('/:id/reprogramar', (req, res, next) => {
  ejecutarUnaVez(req, res, next, 'REPROGRAMAR', async (bd) => {
    if (!esOperacion(req)) {
      throw error(403, 'SIN_PERMISO', 'Solo el operador reprograma entregas.');
    }
    const envio = await obtenerParaEditar(bd, req);
    validarVersion(req, envio);
    if (envio.estado !== 'fallido') {
      throw conflicto(
        'ESTADO_NO_PERMITE',
        `Solo se reprograma una entrega fallida; el envío está ${ETIQUETAS[envio.estado]}.`,
        envio
      );
    }

    let courierId = envio.courier_id;
    let etiqueta = envio.transportista_asignado;
    if (req.body?.courierId !== undefined && req.body?.courierId !== null) {
      const courier = await resolverCourier(bd, { courierId: req.body.courierId });
      if (courier.id !== envio.courier_id) {
        await validarCapacidad(bd, courier, [envio.id]);
      }
      courierId = courier.id;
      etiqueta = etiquetaCourier(courier);
    }

    const actualizado = await bd.query(
      `UPDATE envios SET estado = 'reprogramado', courier_id = $1, transportista_asignado = $2,
              version = version + 1, actualizado_en = NOW()
       WHERE id = $3 RETURNING *`,
      [courierId, etiqueta, envio.id]
    );
    await registrarEvento(bd, envio.id, 'reprogramado', req.usuario.id);
    return { estado: 200, cuerpo: aJson(actualizado.rows[0]), idEnvio: envio.id, avisos: [avisoDeEstado(envio, 'reprogramado')] };
  });
});

module.exports = {
  rutasEnvios,
  validarCambioAdministrador,
  leerDestinatario,
  aJson,
  ejecutarUnaVez,
  esOperacion,
  resolverCourier,
  validarCapacidad,
  contarActivos,
  etiquetaCourier,
  obtenerParaEditar,
  conflicto,
  registrarEvento,
  leerFechaEvento,
  leerUbicacion,
  ETIQUETAS,
  ESTADOS_CERRADOS,
  MAX_INTENTOS,
  mensajeAvisoFallida
};
