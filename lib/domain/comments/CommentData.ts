/** Comment payload consumed by the agent's comment pipeline. */
export type CommentData = {
  comment: string;
  no?: number;
  isOwner?: boolean;
  anonymity: boolean;
  name?: string;
  userId?: string;
  hasGift: boolean;
};
