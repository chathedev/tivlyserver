'use strict';

const nodemailer = require('nodemailer');
const { cleanEmailList, decodeBase64, isNonEmptyString } = require('../utils');

const MAX_ATTACHMENT_BYTES = 15 * 1024 * 1024;

const validationError = (code, message, status = 400) =>
  Object.assign(new Error(message), { code, status });

const createMailService = (config) => {
  const transportOptions = {
    host: config.mailHost,
    port: config.mailPort,
    secure: config.mailSecure,
  };

  if (config.mailUser && config.mailPass) {
    transportOptions.auth = {
      user: config.mailUser,
      pass: config.mailPass,
    };
  }

  const transporter = nodemailer.createTransport(transportOptions);

  transporter
    .verify()
    .then(() => {
      console.info(`Mail transport ready: ${config.mailHost}:${config.mailPort}`);
    })
    .catch((error) => {
      console.error(`Mail transport verification failed: ${error.message}`);
    });

  const sendProtocolEmail = async ({ recipients, subject, message, documentBlob, fileName }) => {
    const cleanedRecipients = cleanEmailList(recipients);
    if (!cleanedRecipients.length) {
      throw validationError('invalid_recipients', 'Provide at least one valid recipient email address.');
    }
    if (!isNonEmptyString(subject)) {
      throw validationError('invalid_subject', 'Subject is required.');
    }
    if (!isNonEmptyString(message)) {
      throw validationError('invalid_message', 'Message body is required.');
    }
    const attachment = decodeBase64(documentBlob);
    if (!attachment?.length) {
      throw validationError('invalid_document', 'Document blob must be valid base64 data.');
    }
    if (attachment.length > MAX_ATTACHMENT_BYTES) {
      throw validationError('attachment_too_large', 'Document exceeds the 15MB attachment limit.', 413);
    }

    try {
      const info = await transporter.sendMail({
        from: config.mailFrom,
        to: cleanedRecipients,
        replyTo: config.mailFrom,
        subject: subject.trim(),
        text: message.trim(),
        html: message.trim(),
        attachments: [
          {
            filename: isNonEmptyString(fileName) ? fileName.trim() : 'meeting-protocol.pdf',
            content: attachment,
          },
        ],
      });

      console.info(
        `Protocol email sent to ${cleanedRecipients.join(', ')} (messageId: ${info?.messageId || 'unknown'})`,
      );

      return info;
    } catch (error) {
      if (error?.code === 'EAUTH' || /auth/i.test(error?.message || '')) {
        console.error(`SMTP authentication failed: ${error.message}`);
        const authError = validationError(
          'mail_auth_failed',
          'Email delivery is temporarily unavailable. Please verify SMTP credentials.',
          502,
        );
        authError.cause = error;
        throw authError;
      }

      console.error(`Failed to send protocol email: ${error.message}`, error);
      const failure = validationError(
        'mail_send_failed',
        'Unable to send email right now. Please try again later.',
        502,
      );
      failure.cause = error;
      throw failure;
    }
  };

  return { sendProtocolEmail };
};

module.exports = { createMailService };
