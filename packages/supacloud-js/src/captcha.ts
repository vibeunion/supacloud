import type { FetchTransport } from "./bounded-rpc-fetch.js";
import { resolveFetchTransport } from "./runtime-compat.js";

export type CaptchaProviderKind = "turnstile" | "hcaptcha" | "recaptcha" | "geetest" | "local";

export type CaptchaVerifyInput = {
  provider?: CaptchaProviderKind;
  token: string;
  remote_ip?: string;
  expected_action?: string;
  captcha_id?: string;
  lot_number?: string;
  captcha_output?: string;
  pass_token?: string;
  gen_time?: string;
};

export type CaptchaVerifyResult = {
  verified: boolean;
  provider: CaptchaProviderKind;
  score?: number;
  action?: string;
  hostname?: string;
  challenge_ts?: string;
  error_codes?: string[];
};

export type CaptchaClientOptions = {
  managementApiUrl: string;
  projectRef: string;
  getAccessToken: () => Promise<string | null> | string | null;
  transport?: FetchTransport;
};

export class SupaCloudCaptchaClient {
  constructor(private readonly options: CaptchaClientOptions) {}

  async verify(input: CaptchaVerifyInput): Promise<CaptchaVerifyResult> {
    const transport = resolveFetchTransport(this.options.transport);
    const token = await this.options.getAccessToken();
    const response = await transport(
      `${this.options.managementApiUrl}/v1/projects/${this.options.projectRef}/captcha/verify`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
        },
        body: JSON.stringify(input),
      },
    );
    if (!response.ok) {
      throw new Error(`SupaCloud captcha verification failed (${response.status})`);
    }
    return (await response.json()) as CaptchaVerifyResult;
  }
}
