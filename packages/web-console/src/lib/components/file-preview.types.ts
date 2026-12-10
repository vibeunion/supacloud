export interface PreviewFile {
  readonly name: string;
  readonly type: string;
  readonly size: number | string;
  readonly contentUrl: string;
  readonly previewUrl?: string;
}
