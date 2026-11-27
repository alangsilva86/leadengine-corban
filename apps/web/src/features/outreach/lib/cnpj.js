/**
 * CNPJ: máscara "00.000.000/0000-00" e validação dos dígitos verificadores.
 * Aceita também o CNPJ alfanumérico (IN RFB 2.229/2024, emitido desde julho de 2026): as 12 primeiras
 * posições podem ter letras; os 2 dígitos verificadores continuam numéricos.
 */

const CNPJ_LENGTH = 14;

/** Só letras/números, em maiúsculas, no máximo 14. */
export const cleanCnpj = (value) =>
  String(value ?? '')
    .toUpperCase()
    .replace(/[^0-9A-Z]/g, '')
    .slice(0, CNPJ_LENGTH);

/** Máscara progressiva para digitação. */
export const maskCnpj = (value) => {
  const raw = cleanCnpj(value);
  const parts = [raw.slice(0, 2), raw.slice(2, 5), raw.slice(5, 8), raw.slice(8, 12), raw.slice(12, 14)];
  let masked = parts[0];
  if (parts[1]) masked += `.${parts[1]}`;
  if (parts[2]) masked += `.${parts[2]}`;
  if (parts[3]) masked += `/${parts[3]}`;
  if (parts[4]) masked += `-${parts[4]}`;
  return masked;
};

const charValue = (char) => char.charCodeAt(0) - 48;

const checkDigit = (base) => {
  const weights = base.length === 12 ? [5, 4, 3, 2, 9, 8, 7, 6, 5, 4, 3, 2] : [6, 5, 4, 3, 2, 9, 8, 7, 6, 5, 4, 3, 2];
  const sum = base.split('').reduce((total, char, index) => total + charValue(char) * weights[index], 0);
  const rest = sum % 11;
  return rest < 2 ? 0 : 11 - rest;
};

export const isValidCnpj = (value) => {
  const raw = cleanCnpj(value);
  if (raw.length !== CNPJ_LENGTH) return false;
  if (!/^[0-9A-Z]{12}\d{2}$/.test(raw)) return false;
  if (/^(\d)\1{13}$/.test(raw)) return false;
  const first = checkDigit(raw.slice(0, 12));
  const second = checkDigit(raw.slice(0, 12) + String(first));
  return raw.endsWith(`${first}${second}`);
};
