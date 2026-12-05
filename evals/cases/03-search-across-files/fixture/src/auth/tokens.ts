export function mintToken(userId: string): string {
    return `tok_${userId}_${Date.now()}`;
}
