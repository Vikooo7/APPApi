// Personal de RutaLog: la empresa da de alta (contrata) y de baja (despido o renuncia) a quienes usan
// la App Courier y la App Admin. Una cuenta dada de baja no se borra (su historial queda en los envíos),
// solo deja de poder entrar.
const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const express = require('express');
const { consulta, transaccion } = require('./db');
const { requiereSesion, error, olvidarEstadoCuenta, FORMATO_CORREO, CLAVE_MINIMA } = require('./auth');
const { ZONAS } = require('./esquema');

const rutasPersonal = express.Router();

const ROLES_PERSONAL = ['courier', 'operador', 'administrador'];
// Con la carga en su poder (ya la recogió): no se puede dar de baja hasta que la entregue o la devuelva.
const ESTADOS_CON_CARGA = ['recogido', 'en_transito', 'en_reparto', 'fallido', 'reprogramado'];

/** El administrador gestiona a todo el personal; el operador, solo a los couriers. */
function puedeGestionar(rolActor, rolObjetivo) {
  if (!ROLES_PERSONAL.includes(rolObjetivo)) return false;
  if (rolActor === 'administrador') return true;
  if (rolActor === 'operador') return rolObjetivo === 'courier';
  return false;
}

function rolesGestionables(rolActor) {
  return ROLES_PERSONAL.filter((r) => puedeGestionar(rolActor, r));
}

/**
 * Valida los datos de una alta. La contraseña es opcional: sin ella la persona entra con Google
 * (con el mismo correo); con ella también puede entrar con correo y contraseña.
 */
function validarAlta(cuerpo, rolActor) {
  const nombre = String(cuerpo?.nombre || '').trim().replace(/\s+/g, ' ');
  const correo = String(cuerpo?.correo || '').trim().toLowerCase();
  const rol = String(cuerpo?.rol || '');
  const clave = cuerpo?.clave ? String(cuerpo.clave) : null;
  if (!nombre || !correo || !rol) {
    throw error(422, 'DATOS_INCOMPLETOS', 'Completa el nombre, el correo y el rol.');
  }
  if (nombre.length < 3 || nombre.length > 80) {
    throw error(422, 'NOMBRE_INVALIDO', 'El nombre debe tener entre 3 y 80 caracteres.');
  }
  if (correo.length > 120 || !FORMATO_CORREO.test(correo)) {
    throw error(422, 'CORREO_INVALIDO', 'Ingresa un correo válido, por ejemplo nombre@gmail.com.');
  }
  if (!ROLES_PERSONAL.includes(rol)) {
    throw error(422, 'ROL_INVALIDO', 'El rol debe ser courier, operador o administrador.');
  }
  if (!puedeGestionar(rolActor, rol)) {
    throw error(403, 'SIN_PERMISO', 'Solo el administrador puede dar de alta a operadores y administradores.');
  }
  if (clave !== null) {
    if (clave.length < CLAVE_MINIMA || clave.length > 72 || !/[A-Za-z]/.test(clave) || !/\d/.test(clave)) {
      throw error(422, 'CLAVE_DEBIL', `La contraseña inicial debe tener al menos ${CLAVE_MINIMA} caracteres y combinar letras y números.`);
    }
  }
  let zona = null;
  let placa = null;
  if (rol === 'courier') {
    zona = String(cuerpo?.zona || '');
    placa = String(cuerpo?.placa || '').trim().toUpperCase();
    if (!Object.keys(ZONAS).includes(zona)) {
      throw error(422, 'ZONA_INVALIDA', `Elige la zona del courier: ${Object.keys(ZONAS).join(', ')}.`);
    }
    if (!/^[A-Z0-9-]{5,8}$/.test(placa)) {
      throw error(422, 'PLACA_INVALIDA', 'Ingresa la placa del vehículo, por ejemplo ABC-123.');
    }
  }
  return { nombre, correo, rol, clave, zona, placa };
}

function aJson(u) {
  return {
    id: u.id,
    nombre: u.nombre,
    correo: u.correo,
    rol: u.rol,
    activo: u.activo !== false,
    zona: u.zona || null,
    placa: u.placa || null,
    altaEn: u.alta_en,
    bajaEn: u.baja_en,
    enviosEnCurso: u.envios_en_curso ?? 0
  };
}

function soloPersonalAutorizado(req, res, next) {
  if (rolesGestionables(req.usuario.rol).length === 0) {
    return next(error(403, 'SIN_PERMISO', 'Solo el operador o el administrador gestionan al personal.'));
  }
  next();
}

/** GET /api/personal → el personal que esta persona puede gestionar, con sus envíos en curso. */
rutasPersonal.get('/personal', requiereSesion, soloPersonalAutorizado, async (req, res, next) => {
  try {
    const roles = rolesGestionables(req.usuario.rol);
    const { rows } = await consulta(
      `SELECT u.id, u.nombre, u.correo, u.rol, u.activo, u.zona, u.placa, u.alta_en, u.baja_en,
              COUNT(e.id) FILTER (WHERE e.estado <> ALL($2::text[]))::int AS envios_en_curso
       FROM usuarios u
       LEFT JOIN envios e ON e.courier_id = u.id AND NOT e.eliminado
       WHERE u.rol = ANY($1::text[])
       GROUP BY u.id
       ORDER BY u.activo DESC, u.rol, u.nombre`,
      [roles, ['entregado', 'devuelto']]
    );
    res.json({ datos: rows.map(aJson), rolesGestionables: roles, zonas: Object.keys(ZONAS) });
  } catch (e) {
    next(e);
  }
});

/**
 * POST /api/personal { nombre, correo, rol, zona?, placa?, clave? } → 201 alta.
 * Si el correo era de alguien del personal dado de baja con el mismo rol, se reactiva (recontratación).
 */
rutasPersonal.post('/personal', requiereSesion, soloPersonalAutorizado, async (req, res, next) => {
  try {
    const alta = validarAlta(req.body, req.usuario.rol);
    const { rows } = await consulta('SELECT * FROM usuarios WHERE correo = $1', [alta.correo]);
    const existente = rows[0];
    const claveHash = bcrypt.hashSync(alta.clave || crypto.randomBytes(32).toString('hex'), 10);

    if (existente) {
      if (existente.rol === 'cliente') {
        throw error(409, 'CORREO_DE_CLIENTE', 'Ese correo ya es de una cuenta de cliente. Usa otro correo para el personal.');
      }
      if (existente.activo !== false) {
        throw error(409, 'YA_REGISTRADO', 'Ese correo ya pertenece a alguien del personal activo.');
      }
      if (existente.rol !== alta.rol || !puedeGestionar(req.usuario.rol, existente.rol)) {
        throw error(409, 'ROL_DISTINTO', `Ese correo era de un ${existente.rol} dado de baja. Reactívalo con su rol o usa otro correo.`);
      }
      const reactivado = await consulta(
        `UPDATE usuarios SET nombre = $2, zona = $3, placa = $4, activo = TRUE, baja_en = NULL, alta_en = NOW()
           ${alta.clave ? ', clave_hash = $5' : ''}
         WHERE id = $1 RETURNING *`,
        alta.clave ? [existente.id, alta.nombre, alta.zona, alta.placa, claveHash] : [existente.id, alta.nombre, alta.zona, alta.placa]
      );
      olvidarEstadoCuenta(existente.id);
      return res.json({ ...aJson(reactivado.rows[0]), reactivado: true });
    }

    const creado = await consulta(
      `INSERT INTO usuarios (nombre, correo, clave_hash, rol, zona, placa, activo, alta_en)
       VALUES ($1, $2, $3, $4, $5, $6, TRUE, NOW())
       ON CONFLICT (correo) DO NOTHING
       RETURNING *`,
      [alta.nombre, alta.correo, claveHash, alta.rol, alta.zona, alta.placa]
    );
    if (!creado.rows[0]) {
      throw error(409, 'YA_REGISTRADO', 'Ese correo ya está registrado. Vuelve a intentarlo.');
    }
    res.status(201).json({ ...aJson(creado.rows[0]), reactivado: false });
  } catch (e) {
    next(e);
  }
});

/**
 * PATCH /api/personal/:id { activo } → baja (despido o renuncia) o reactivación.
 * Al dar de baja a un courier: no puede tener carga en su poder; sus recojos pendientes vuelven a "sin courier".
 */
rutasPersonal.patch('/personal/:id', requiereSesion, soloPersonalAutorizado, async (req, res, next) => {
  try {
    const id = Number(req.params.id);
    if (typeof req.body?.activo !== 'boolean') {
      throw error(422, 'DATOS_INCOMPLETOS', 'Indica si la cuenta queda activa (true) o dada de baja (false).');
    }
    const activo = req.body.activo;
    if (id === req.usuario.id) {
      throw error(409, 'PROPIA_CUENTA', 'No puedes dar de baja ni reactivar tu propia cuenta.');
    }

    const resultado = await transaccion(async (bd) => {
      const { rows } = await bd.query('SELECT * FROM usuarios WHERE id = $1 FOR UPDATE', [id]);
      const persona = rows[0];
      if (!persona || !ROLES_PERSONAL.includes(persona.rol)) {
        throw error(404, 'NO_ENCONTRADO', 'No existe esa persona en el personal.');
      }
      if (!puedeGestionar(req.usuario.rol, persona.rol)) {
        throw error(403, 'SIN_PERMISO', 'Solo el administrador puede gestionar a operadores y administradores.');
      }
      let recojosLiberados = 0;
      if (!activo) {
        if (persona.rol === 'administrador') {
          const otros = await bd.query("SELECT COUNT(*)::int AS n FROM usuarios WHERE rol = 'administrador' AND activo AND id <> $1", [id]);
          if (otros.rows[0].n === 0) {
            throw error(409, 'ULTIMO_ADMINISTRADOR', 'Es el único administrador activo: da de alta a otro antes de darlo de baja.');
          }
        }
        if (persona.rol === 'courier') {
          const carga = await bd.query(
            'SELECT COUNT(*)::int AS n FROM envios WHERE courier_id = $1 AND NOT eliminado AND estado = ANY($2::text[])',
            [id, ESTADOS_CON_CARGA]
          );
          if (carga.rows[0].n > 0) {
            throw error(
              409,
              'TIENE_CARGA',
              `Tiene ${carga.rows[0].n} envío(s) en su poder. Espera a que los entregue o devuelva antes de darlo de baja.`
            );
          }
          // Los recojos que aún no hizo vuelven a la lista de "sin courier" para reasignarlos.
          const liberados = await bd.query(
            `UPDATE envios SET courier_id = NULL, transportista_asignado = NULL, version = version + 1, actualizado_en = NOW()
             WHERE courier_id = $1 AND NOT eliminado AND estado = 'pendiente'`,
            [id]
          );
          recojosLiberados = liberados.rowCount;
          await bd.query('DELETE FROM paradas WHERE courier_id = $1 AND fecha >= CURRENT_DATE', [id]);
        }
        // Sus celulares dejan de recibir avisos.
        await bd.query('DELETE FROM dispositivos WHERE usuario_id = $1', [id]);
      }
      const actualizado = await bd.query(
        `UPDATE usuarios SET activo = $2, baja_en = CASE WHEN $2 THEN NULL ELSE NOW() END,
                alta_en = CASE WHEN $2 THEN NOW() ELSE alta_en END
         WHERE id = $1 RETURNING *`,
        [id, activo]
      );
      return { persona: actualizado.rows[0], recojosLiberados };
    });

    olvidarEstadoCuenta(id);
    res.json({ ...aJson(resultado.persona), recojosLiberados: resultado.recojosLiberados });
  } catch (e) {
    next(e);
  }
});

module.exports = { rutasPersonal, puedeGestionar, rolesGestionables, validarAlta };
