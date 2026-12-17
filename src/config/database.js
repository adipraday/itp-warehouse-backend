import mysql from 'mysql2/promise';

// Quantities are DECIMAL(15,3) (multi-satuan Fase A, docs/desain-multi-satuan.md) and scale 3 is
// reserved for them: money is scale 2, FIFO unit costs scale 6. mysql2 returns every DECIMAL as a
// string (decimalNumbers: false keeps money exact), but quantities used to be INT and were compared
// and summed as JS numbers all over the services ("9.000" < "10.000" is false as strings). So a
// DECIMAL whose text has exactly three digits after the point (a qty column, SUM of one, or a
// difference of two) is handed back as a Number, the way INT was. mysql2 does not pass the column's
// scale to typeCast, but MySQL/MariaDB always print a DECIMAL with its full scale, so the text
// itself tells us. Money and cost stay strings exactly as before.
const QUANTITY_TEXT = /^-?\d+\.\d{3}$/;

export function castQuantityDecimal(field, next) {
  if (field.type === 'NEWDECIMAL') {
    const text = field.string();
    if (text === null) return null;
    return QUANTITY_TEXT.test(text) ? Number(text) : text;
  }
  return next();
}

export function createPool(env) {
  return mysql.createPool({
    host: env.DB_HOST,
    port: env.DB_PORT,
    user: env.DB_USER,
    password: env.DB_PASSWORD,
    database: env.DB_NAME,
    waitForConnections: true,
    connectionLimit: env.DB_CONNECTION_LIMIT,
    queueLimit: 0,
    decimalNumbers: false,
    dateStrings: true,
    typeCast: castQuantityDecimal
  });
}
