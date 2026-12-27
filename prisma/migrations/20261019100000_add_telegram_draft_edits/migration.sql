CREATE TYPE "ChannelDraftEditField" AS ENUM ('AMOUNT', 'WALLET');

ALTER TABLE "assistant_financial_drafts"
  ADD COLUMN "revision" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN "channel_edit_field" "ChannelDraftEditField",
  ADD COLUMN "channel_edit_connection_id" TEXT;

ALTER TABLE "channel_callback_tokens" ADD COLUMN "draft_revision" INTEGER;

ALTER TYPE "ChannelCallbackInteractionType" ADD VALUE 'DRAFT_EDIT_AMOUNT';
ALTER TYPE "ChannelCallbackInteractionType" ADD VALUE 'DRAFT_EDIT_WALLET';
ALTER TYPE "ChannelCallbackInteractionType" ADD VALUE 'DRAFT_SELECT_WALLET';
ALTER TYPE "ChannelCallbackInteractionType" ADD VALUE 'DRAFT_RESUME_REVIEW';
