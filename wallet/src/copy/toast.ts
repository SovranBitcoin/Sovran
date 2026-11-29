import { paymentCopyDefaults as copy } from "./defaults";

/** What a payment toast says, by payment kind. */
export const paymentToastCopy = {
  receive: {
    working: copy["toast.receive.working"],
    message: copy["toast.receive.message"],
    processing: copy["toast.receive.processing"],
    confirmed: copy["toast.receive.confirmed"],
    failed: copy["toast.receive.failed"],
  },
  send: {
    working: copy["toast.send.working"],
    message: copy["toast.send.message"],
    processing: copy["toast.send.processing"],
    confirmed: copy["toast.send.confirmed"],
    failed: copy["toast.send.failed"],
  },
  "payment-request": {
    working: copy["toast.paymentRequest.working"],
    message: copy["toast.paymentRequest.message"],
    processing: copy["toast.paymentRequest.processing"],
    handedOff: copy["toast.paymentRequest.handedOff"],
    confirmed: copy["toast.paymentRequest.confirmed"],
    failed: copy["toast.paymentRequest.failed"],
  },
  melt: {
    working: copy["toast.melt.working"],
    message: copy["toast.melt.message"],
    processing: copy["toast.melt.processing"],
    confirmed: copy["toast.melt.confirmed"],
    failed: copy["toast.melt.failed"],
  },
  "receive-ecash": {
    working: copy["toast.receiveEcash.working"],
    message: copy["toast.receiveEcash.message"],
    processing: copy["toast.receiveEcash.processing"],
    confirmed: copy["toast.receiveEcash.confirmed"],
    failed: copy["toast.receiveEcash.failed"],
  },
  slow: {
    title: copy["toast.slow.title"],
    subtitle: copy["toast.slow.subtitle"],
  },
  unconfirmed: {
    title: copy["toast.unconfirmed.title"],
    subtitle: copy["toast.unconfirmed.subtitle"],
  },
} as const;
