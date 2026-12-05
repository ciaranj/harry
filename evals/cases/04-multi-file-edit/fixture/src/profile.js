import { fetchUsr } from './users.js';

export function displayName(id) {
    const user = fetchUsr(id);
    return user ? user.name : 'unknown';
}
