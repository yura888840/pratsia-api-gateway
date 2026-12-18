// Groups own paths, not permissions. Next.js authorizes each action and resource.
export const routes = {
    common: {
        "/api/auth": ["POST"],
        "/api/auth/recovery": ["POST"],
        "/api/auth/google": ["POST"],
        "/api/auth/google/callback": ["GET"],
        "/api/chat": ["POST"],
        "/api/jobs": ["GET"],
        "/api/platform": ["GET", "POST"],
    },
    applicant: { "/api/applicant": ["GET", "POST"] },
    employer: {
        "/api/employer": ["GET", "POST"],
        "/api/company": ["GET", "POST"],
    },
    admin: {
        "/api/moderation": ["GET", "POST"],
        "/api/articles": ["POST"],
    },
};

export const methods = new Map(Object.values(routes).flatMap(group => Object.entries(group)));
