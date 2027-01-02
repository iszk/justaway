type ErrorStatus = 400 | 401 | 403 | 404 | 409 | 429 | 503;
type ErrorCode =
	| "invalid_request"
	| "unauthorized"
	| "forbidden"
	| "not_found"
	| "duplicate_job"
	| "queue_full"
	| "project_unavailable";

export class ApiError extends Error {
	readonly status: ErrorStatus;
	readonly code: ErrorCode;
	readonly jobId?: string;

	constructor(
		status: ErrorStatus,
		code: ErrorCode,
		message: string,
		jobId?: string,
	) {
		super(message);
		this.status = status;
		this.code = code;
		this.jobId = jobId;
	}
	body() {
		return {
			error: this.code,
			message: this.message,
			...(this.jobId ? { jobId: this.jobId } : {}),
		};
	}
}

export function invalidRequest(message: string) {
	return new ApiError(400, "invalid_request", message);
}

export function notFound(message: string) {
	return new ApiError(404, "not_found", message);
}
