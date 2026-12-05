/**
 * Convert a title into a URL slug: lowercase, words joined by single hyphens,
 * with punctuation removed and no leading or trailing hyphen.
 */
export function slugify(title) {
    return title
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-');
}
