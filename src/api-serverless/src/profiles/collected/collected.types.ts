import { FullPageRequest } from '../../page-request';
import type { ApiCollectedCard } from '@/api/generated/models/ApiCollectedCard';

export enum CollectionType {
  MEMES = 'MEMES',
  GRADIENTS = 'GRADIENTS',
  MEMELAB = 'MEMELAB',
  NEXTGEN = 'NEXTGEN'
}

export enum CardSeizedStatus {
  SEIZED = 'SEIZED',
  NOT_SEIZED = 'NOT_SEIZED',
  ALL = 'ALL'
}

export type CollectedCard = Readonly<ApiCollectedCard>;

export interface CollectedQuery extends FullPageRequest<
  'token_id' | 'tdh' | 'rank'
> {
  readonly identity: string;
  readonly collection: CollectionType | null;
  readonly account_for_consolidations: boolean;
  readonly seized: CardSeizedStatus;
  readonly szn: string | null;
}
