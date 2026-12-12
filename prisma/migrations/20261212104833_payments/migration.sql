-- CreateTable
CREATE TABLE "payments" (
  "id" uuid NOT NULL DEFAULT uuidv7(),
  "booking_id" uuid NOT NULL,
  "amount_minor" integer NOT NULL,
  "status" text NOT NULL DEFAULT 'pending',
  "provider" text NOT NULL DEFAULT 'mock',
  "provider_ref" text,
  "created_at" timestamptz(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" timestamptz(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "payments_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "payments_provider_ref_key" ON "payments" ("provider_ref");

-- AddForeignKey
ALTER TABLE "payments"
ADD CONSTRAINT "payments_booking_id_fkey" FOREIGN KEY ("booking_id") REFERENCES "bookings" ("id") ON DELETE RESTRICT ON UPDATE NO ACTION;

-- AddAmountMinorPositiveCheck
ALTER TABLE payments
ADD CONSTRAINT payments_amount_minor_positive_check CHECK (amount_minor > 0);

-- AddStatusCheck
ALTER TABLE payments
ADD CONSTRAINT payments_status_check CHECK (status IN ('pending', 'succeeded', 'failed'));
