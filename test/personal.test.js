// Personal: quién puede dar de alta o de baja a quién, y validación de los datos de una alta.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { puedeGestionar, rolesGestionables, validarAlta } = require('../src/personal');

test('el administrador gestiona a todo el personal; el operador, solo a los couriers', () => {
  assert.deepEqual(rolesGestionables('administrador'), ['courier', 'operador', 'administrador']);
  assert.deepEqual(rolesGestionables('operador'), ['courier']);
  assert.deepEqual(rolesGestionables('courier'), []);
  assert.deepEqual(rolesGestionables('cliente'), []);
  assert.equal(puedeGestionar('operador', 'administrador'), false);
  assert.equal(puedeGestionar('administrador', 'cliente'), false, 'los clientes no son personal');
});

test('alta de courier: pide zona y placa válidas', () => {
  const base = { nombre: 'Ana Ruiz', correo: 'Ana.Ruiz@Gmail.com', rol: 'courier', zona: 'Sur', placa: 'abc-123' };
  const alta = validarAlta(base, 'operador');
  assert.equal(alta.correo, 'ana.ruiz@gmail.com');
  assert.equal(alta.placa, 'ABC-123');
  assert.equal(alta.clave, null, 'sin contraseña: entra con Google');
  assert.throws(() => validarAlta({ ...base, zona: 'Selva' }, 'operador'), { codigo: 'ZONA_INVALIDA' });
  assert.throws(() => validarAlta({ ...base, placa: '12' }, 'operador'), { codigo: 'PLACA_INVALIDA' });
});

test('alta: valida correo, contraseña inicial y permisos', () => {
  const base = { nombre: 'Luis Soto', correo: 'luis@rutalog.pe', rol: 'operador' };
  assert.throws(() => validarAlta(base, 'operador'), { codigo: 'SIN_PERMISO' });
  assert.equal(validarAlta(base, 'administrador').zona, null);
  assert.throws(() => validarAlta({ ...base, correo: 'luis' }, 'administrador'), { codigo: 'CORREO_INVALIDO' });
  assert.throws(() => validarAlta({ ...base, clave: 'corta1' }, 'administrador'), { codigo: 'CLAVE_DEBIL' });
  assert.throws(() => validarAlta({ ...base, clave: 'solamenteletras' }, 'administrador'), { codigo: 'CLAVE_DEBIL' });
  assert.equal(validarAlta({ ...base, clave: 'Bienvenido2026' }, 'administrador').clave, 'Bienvenido2026');
  assert.throws(() => validarAlta({ ...base, rol: 'cliente' }, 'administrador'), { codigo: 'ROL_INVALIDO' });
});
