const DIRECTORY = {
    u1: { id: 'u1', name: 'Ada' },
    u2: { id: 'u2', name: 'Grace' },
};

export function fetchUsr(id) {
    return DIRECTORY[id] ?? null;
}
