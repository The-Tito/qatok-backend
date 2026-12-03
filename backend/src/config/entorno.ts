/**
 * Configuración externa (guía §7.6): todo sale de variables de entorno, validadas al arrancar.
 * En local se leen de la raíz del repo (.env); en CI llegan como variables del sistema.
 */
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';

const ARCHIVO_ENV = fileURLToPath(new URL('../../../.env', import.meta.url));

const puerto = z.coerce.number().int().min(1).max(65535);
const texto = z.string().min(1);

const EsquemaEntorno = z
  .object({
    NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
    API_PORT: puerto.default(4000),
    CORS_ORIGEN: z.url().default('http://localhost:3000'),
    DB_TIMEOUT_MS: z.coerce.number().int().positive().default(2000),
    JWT_SECRET: z.string().min(32, 'debe tener al menos 32 caracteres'),

    POSTGRES_HOST: texto,
    POSTGRES_PORT: puerto,
    POSTGRES_DB: texto,
    POSTGRES_USER: texto,
    POSTGRES_PASSWORD: texto,
    // TLS hacia PostgreSQL: off en local; verify en un servicio administrado (p. ej. RDS),
    // validando el certificado con la CA del proveedor (POSTGRES_SSL_CA).
    POSTGRES_SSL: z.enum(['off', 'require', 'verify']).default('off'),
    POSTGRES_SSL_CA: texto.optional(),

    // Servicio administrado (p. ej. Atlas): URI sin credenciales, como mongodb+srv://host/.
    // Sin ella, la URI se arma con MONGO_HOST y MONGO_PORT, como en el entorno local.
    MONGO_URI: z
      .string()
      .regex(
        /^mongodb(\+srv)?:\/\/[^@/]+\/?(\?.*)?$/,
        'debe ser mongodb[+srv]://host/ sin credenciales',
      )
      .optional(),
    MONGO_HOST: texto.optional(),
    MONGO_PORT: puerto.optional(),
    MONGO_DB: texto,
    MONGO_USER: texto,
    MONGO_PASSWORD: texto,

    NEO4J_HOST: texto,
    NEO4J_BOLT_PORT: puerto,
    NEO4J_USER: texto,
    NEO4J_PASSWORD: z.string().min(8),
  })
  .superRefine((e, ctx) => {
    if (e.MONGO_URI === undefined) {
      if (e.MONGO_HOST === undefined)
        ctx.addIssue({ code: 'custom', path: ['MONGO_HOST'], message: 'requerido sin MONGO_URI' });
      if (e.MONGO_PORT === undefined)
        ctx.addIssue({ code: 'custom', path: ['MONGO_PORT'], message: 'requerido sin MONGO_URI' });
    }
    if (e.POSTGRES_SSL === 'verify' && e.POSTGRES_SSL_CA === undefined) {
      ctx.addIssue({
        code: 'custom',
        path: ['POSTGRES_SSL_CA'],
        message: 'requerido con POSTGRES_SSL=verify',
      });
    }
  });

export type Entorno = z.infer<typeof EsquemaEntorno>;

/**
 * Valida la configuración. Si falta algo, falla con la lista de variables a corregir.
 * Las variables ya definidas en el sistema tienen prioridad sobre el archivo .env.
 */
export function cargarEntorno(fuente: NodeJS.ProcessEnv = process.env): Entorno {
  if (fuente === process.env && existsSync(ARCHIVO_ENV)) process.loadEnvFile(ARCHIVO_ENV);
  const resultado = EsquemaEntorno.safeParse(fuente);
  if (!resultado.success) {
    const lineas = resultado.error.issues.map((i) => `  - ${i.path.join('.')}: ${i.message}`);
    throw new Error(
      `Configuración inválida (revisa tu .env o créalo con npm run setup:env):\n${lineas.join('\n')}`,
    );
  }
  return resultado.data;
}
