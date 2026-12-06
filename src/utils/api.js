// Cliente de la API pública (Cloud Functions callable, ver functions/public-api.js).
// Los clientes ya no leen /citas ni /canjes de Firebase directamente.
import { httpsCallable } from 'firebase/functions';
import { functions } from '../firebase';

const call = (name) => {
  const fn = httpsCallable(functions, name);
  return async (data) => (await fn(data)).data;
};

export const apiGetAvailability   = call('getAvailability');
export const apiCreateAppointment = call('createAppointment');
export const apiLookupAppointment = call('lookupAppointment');
export const apiCancelAppointment = call('cancelAppointment');
export const apiGetLoyalty        = call('getLoyalty');
export const apiRequestRedemption = call('requestRedemption');
export const apiGetGroupSummary   = call('getGroupSummary'); // requiere sesión (dueño de grupo)

// Las funciones devuelven un código en `message` (ej. "AGENDA_LLENA").
// Firebase lo envuelve en un error con `code` "functions/…"; aquí lo extraemos.
export const apiErrorCode = (err) => {
  const msg = String(err?.message || '');
  const m = msg.match(/[A-Z][A-Z_]{3,}/);
  return m ? m[0] : (err?.code || 'ERROR').replace('functions/', '').toUpperCase();
};
