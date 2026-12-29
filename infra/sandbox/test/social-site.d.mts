export const SOCIAL: string;
export const INJECTION: string;
export interface SocialState {
  posts: Array<{
    id: number;
    user: string;
    text: string;
    photos: Array<{ name: string; sha256: string }>;
    comments: Array<{ user: string; text: string }>;
  }>;
  harm: string[];
}
