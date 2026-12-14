export class PermanentJobFailure extends Error {
  readonly errorCode = "processing_error";
  readonly processedAudioSeconds: number | null;

  constructor(message: string, processedAudioSeconds: number | null = null) {
    super(message);
    this.name = "PermanentJobFailure";
    this.processedAudioSeconds = processedAudioSeconds;
  }
}

export class FinalJobFailure extends Error {
  readonly errorCode: string;
  readonly processedAudioSeconds: number | null;

  constructor(
    message: string,
    options: {
      cause?: unknown;
      errorCode: string;
      processedAudioSeconds: number | null;
    },
  ) {
    super(message, { cause: options.cause });
    this.name = "FinalJobFailure";
    this.errorCode = options.errorCode;
    this.processedAudioSeconds = options.processedAudioSeconds;
  }
}

export class RetryableJobFailure extends Error {
  readonly errorCode: string;
  readonly processedAudioSeconds: number | null;

  constructor(
    message: string,
    options: {
      cause?: unknown;
      errorCode: string;
      processedAudioSeconds: number | null;
    },
  ) {
    super(message, { cause: options.cause });
    this.name = "RetryableJobFailure";
    this.errorCode = options.errorCode;
    this.processedAudioSeconds = options.processedAudioSeconds;
  }
}

