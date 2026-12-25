type ErrorStatus = 400 | 401 | 404 | 409 | 429 | 503;
type ErrorCode =
	| "invalid_request"
	| "unauthorized"
	| "not_found"
	| "duplicate_job"
	| "queue_full"
	| "project_unavailable";

export class ApiError extends Error {
	constructor(
		readonly status: ErrorStatus,
		readonly code: ErrorCode,
		message: string,
		readonly jobId?: string,
	) {
		super(message);
	}
}

export function invalidRequest(message: string) {
	return new ApiError(400, "invalid_request", message);
}

export function notFound(message: string) {
	return new ApiError(404, "not_found", message);
}
