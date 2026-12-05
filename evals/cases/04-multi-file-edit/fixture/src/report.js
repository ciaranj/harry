import { fetchUsr } from './users.js';

export function summarise(ids) {
    return ids.map(id => fetchUsr(id)).filter(Boolean).map(u => u.name).join(', ');
}
