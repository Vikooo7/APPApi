// Prueba del personal (alta, baja y recontratación) contra una API local conectada a una COPIA de la base.
// Uso: node pruebas/probar-personal.js [http://localhost:3000/api]
// Deja en la base de prueba un courier de prueba dado de baja (no afecta a los demás datos).

const API = process.argv[2] || 'http://localhost:3000/api';
let pasos = 0;
let fallos = 0;

async function llamar(metodo, ruta, token, cuerpo) {
  const r = await fetch(API + ruta, {
    method: metodo,
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: cuerpo ? JSON.stringify(cuerpo) : undefined
  });
  return { http: r.status, datos: await r.json().catch(() => null) };
}
const entrar = (correo, clave = '1234') => llamar('POST', '/auth/login', null, { correo, clave });
function comprobar(descripcion, condicion, detalle) {
  pasos += 1;
  if (condicion) console.log(`  ✔ ${descripcion}`);
  else {
    fallos += 1;
    console.log(`  ✖ ${descripcion}`, detalle !== undefined ? JSON.stringify(detalle) : '');
  }
}

(async () => {
  console.log(`API: ${API}`);
  const operador = (await entrar('supervisor@rutalog.pe')).datos.token; // rol operador
  const administrador = (await entrar('operador@rutalog.pe')).datos.token; // rol administrador
  const cliente = (await entrar('cliente@rutalog.pe')).datos.token;
  const correo = `courier.prueba.${Date.now()}@rutalog.pe`;
  const clave = 'Bienvenido2026';

  const lista = await llamar('GET', '/personal', operador);
  comprobar('el operador ve solo a los couriers', lista.http === 200 && lista.datos.rolesGestionables.join() === 'courier'
    && lista.datos.datos.every((p) => p.rol === 'courier'), lista.datos?.rolesGestionables);
  comprobar('el administrador gestiona a todo el personal',
    (await llamar('GET', '/personal', administrador)).datos?.rolesGestionables?.length === 3);
  comprobar('un cliente no ve al personal (403)', (await llamar('GET', '/personal', cliente)).http === 403);
  comprobar('el operador no puede dar de alta a un operador (403)',
    (await llamar('POST', '/personal', operador, { nombre: 'Otro Operador', correo: `op.${Date.now()}@rutalog.pe`, rol: 'operador' })).http === 403);

  const alta = await llamar('POST', '/personal', operador, { nombre: 'Courier de Prueba', correo, rol: 'courier', zona: 'Sur', placa: 'tst-123', clave });
  comprobar('el operador contrata a un courier (201)', alta.http === 201 && alta.datos.activo && alta.datos.placa === 'TST-123', alta.datos);
  const id = alta.datos?.id;
  const login = await entrar(correo, clave);
  comprobar('el courier nuevo entra con su contraseña inicial', login.http === 200 && login.datos.usuario.rol === 'courier', login.datos);
  const tokenCourier = login.datos?.token;
  comprobar('su sesión funciona', (await llamar('GET', '/courier/ruta', tokenCourier)).http === 200);
  comprobar('aparece para asignar envíos', (await llamar('GET', '/couriers', operador)).datos.datos.some((c) => c.id === id));
  comprobar('el mismo correo no se registra dos veces (409)',
    (await llamar('POST', '/personal', operador, { nombre: 'Repetido', correo, rol: 'courier', zona: 'Sur', placa: 'TST-123' })).datos?.codigo === 'YA_REGISTRADO');
  comprobar('el correo de un cliente no puede ser del personal (409)',
    (await llamar('POST', '/personal', operador, { nombre: 'Cliente', correo: 'cliente@rutalog.pe', rol: 'courier', zona: 'Sur', placa: 'TST-123' })).datos?.codigo === 'CORREO_DE_CLIENTE');

  const baja = await llamar('PATCH', `/personal/${id}`, operador, { activo: false });
  comprobar('el operador lo da de baja', baja.http === 200 && baja.datos.activo === false && baja.datos.recojosLiberados === 0, baja.datos);
  const sesionVieja = await llamar('GET', '/courier/ruta', tokenCourier);
  comprobar('su sesión abierta deja de valer (401 CUENTA_INACTIVA)', sesionVieja.http === 401 && sesionVieja.datos.codigo === 'CUENTA_INACTIVA', sesionVieja.datos);
  const loginBaja = await entrar(correo, clave);
  comprobar('ya no puede iniciar sesión (403)', loginBaja.http === 403 && loginBaja.datos.codigo === 'CUENTA_INACTIVA', loginBaja.datos);
  comprobar('ya no aparece para asignar envíos', !(await llamar('GET', '/couriers', operador)).datos.datos.some((c) => c.id === id));

  const recontrato = await llamar('POST', '/personal', operador, { nombre: 'Courier de Prueba', correo, rol: 'courier', zona: 'Norte', placa: 'TST-124' });
  comprobar('recontratarlo con el mismo correo lo reactiva', recontrato.http === 200 && recontrato.datos.reactivado && recontrato.datos.zona === 'Norte', recontrato.datos);
  comprobar('vuelve a entrar', (await entrar(correo, clave)).http === 200);

  comprobar('nadie se da de baja a sí mismo (409)',
    (await llamar('PATCH', '/personal/' + (await entrar('operador@rutalog.pe')).datos.usuario.id, administrador, { activo: false })).datos?.codigo === 'PROPIA_CUENTA');
  comprobar('el operador no puede dar de baja a un administrador (403)',
    (await llamar('PATCH', '/personal/' + (await entrar('operador@rutalog.pe')).datos.usuario.id, operador, { activo: false })).http === 403);

  await llamar('PATCH', `/personal/${id}`, operador, { activo: false }); // se deja dado de baja

  console.log(`\n${pasos - fallos} de ${pasos} comprobaciones correctas.`);
  process.exitCode = fallos ? 1 : 0;
})().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
