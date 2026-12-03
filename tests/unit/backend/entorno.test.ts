/**
 * Configuración de conexión: el entorno local (host y puerto, sin TLS) y el de servicios
 * administrados (MONGO_URI, POSTGRES_SSL) se validan sin abrir ninguna conexión.
 */
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { cargarEntorno } from '../../../backend/src/config/entorno.js';
import { opcionesSslPostgres, uriMongo } from '../../../backend/src/db/conexiones.js';

const base = {
  JWT_SECRET: 'x'.repeat(32),
  POSTGRES_HOST: 'localhost',
  POSTGRES_PORT: '5433',
  POSTGRES_DB: 'qatok',
  POSTGRES_USER: 'qatok',
  POSTGRES_PASSWORD: 'clave',
  MONGO_HOST: 'localhost',
  MONGO_PORT: '27018',
  MONGO_DB: 'qatok',
  MONGO_USER: 'qatok',
  MONGO_PASSWORD: 'clave',
  NEO4J_HOST: 'localhost',
  NEO4J_BOLT_PORT: '7688',
  NEO4J_USER: 'neo4j',
  NEO4J_PASSWORD: 'clave-neo4j',
};

const sin = (claves: string[]) =>
  Object.fromEntries(Object.entries(base).filter(([clave]) => !claves.includes(clave)));

describe('cargarEntorno: conexión a las bases', () => {
  it('el entorno local no cambia: host y puerto, sin TLS', () => {
    const e = cargarEntorno({ ...base });
    expect(e.POSTGRES_SSL).toBe('off');
    expect(e.MONGO_URI).toBeUndefined();
    expect(uriMongo(e)).toBe('mongodb://localhost:27018/');
    expect(opcionesSslPostgres(e)).toBeUndefined();
  });

  it('la URI de MongoDB no lleva credenciales aunque la contraseña tenga caracteres especiales', () => {
    const e = cargarEntorno({ ...base, MONGO_PASSWORD: 'a@b:c/d' });
    expect(uriMongo(e)).not.toContain('a@b');
  });

  it('con MONGO_URI no exige MONGO_HOST ni MONGO_PORT y la usa tal cual', () => {
    const uri = 'mongodb+srv://qatok.abc12.mongodb.net/?retryWrites=true&w=majority';
    const e = cargarEntorno({ ...sin(['MONGO_HOST', 'MONGO_PORT']), MONGO_URI: uri });
    expect(uriMongo(e)).toBe(uri);
  });

  it('rechaza una MONGO_URI con credenciales', () => {
    expect(() =>
      cargarEntorno({ ...base, MONGO_URI: 'mongodb+srv://usuario:clave@qatok.mongodb.net/' }),
    ).toThrow(/MONGO_URI/);
  });

  it('sin MONGO_URI exige MONGO_HOST y MONGO_PORT', () => {
    expect(() => cargarEntorno(sin(['MONGO_HOST', 'MONGO_PORT']))).toThrow(
      /MONGO_HOST[\s\S]*MONGO_PORT/,
    );
  });

  it('POSTGRES_SSL=require cifra sin verificar el certificado', () => {
    const e = cargarEntorno({ ...base, POSTGRES_SSL: 'require' });
    expect(opcionesSslPostgres(e)).toEqual({ rejectUnauthorized: false });
  });

  it('POSTGRES_SSL=verify exige la CA y la usa para validar el certificado', () => {
    expect(() => cargarEntorno({ ...base, POSTGRES_SSL: 'verify' })).toThrow(/POSTGRES_SSL_CA/);

    const ca = join(mkdtempSync(join(tmpdir(), 'qatok-ca-')), 'ca.pem');
    writeFileSync(ca, '-----BEGIN CERTIFICATE-----\nprueba\n-----END CERTIFICATE-----\n');
    const e = cargarEntorno({ ...base, POSTGRES_SSL: 'verify', POSTGRES_SSL_CA: ca });
    expect(opcionesSslPostgres(e)).toEqual({
      rejectUnauthorized: true,
      ca: expect.stringContaining('BEGIN CERTIFICATE'),
    });
  });

  it('rechaza un valor desconocido de POSTGRES_SSL', () => {
    expect(() => cargarEntorno({ ...base, POSTGRES_SSL: 'si' })).toThrow(/POSTGRES_SSL/);
  });
});
