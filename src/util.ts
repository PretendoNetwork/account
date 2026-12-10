import crypto from 'node:crypto';
import path from 'node:path';
import { S3 } from '@aws-sdk/client-s3';
import fs from 'fs-extra';
import { CronJob } from 'cron';
import { PNG } from 'pngjs';
import { checkMarkedDeletions } from '@/database';
import { sendMail, CreateEmail } from '@/mailer';
import { SystemType } from '@/types/common/system-types';
import { TokenType } from '@/types/common/token-types';
import { config, disabledFeatures } from '@/config-manager';
import { PasswordResetToken } from '@/models/password-reset-token';
import { LOG_ERROR, LOG_SUCCESS } from '@/logger';
import type { IncomingHttpHeaders } from 'node:http';
import type { ParserOptions as PNGParserOptions } from 'pngjs';
import type { ParsedQs } from 'qs';
import type mongoose from 'mongoose';
import type express from 'express';
import type { ObjectCannedACL } from '@aws-sdk/client-s3';
import type { IPNID, IPNIDMethods } from '@/types/mongoose/pnid';
import type { SafeQs } from '@/types/common/safe-qs';
import type { HydratedServerDocument } from '@/types/mongoose/server';
import type { ServiceTokenOptions } from '@/types/common/service-token-options';

let s3: S3;

if (!disabledFeatures.s3) {
	s3 = new S3({
		endpoint: config.s3.endpoint,
		forcePathStyle: config.s3.forcePathStyle,
		region: config.s3.region,

		credentials: {
			accessKeyId: config.s3.key,
			secretAccessKey: config.s3.secret
		}
	});
}

const NNID_VALID_CHARACTERS_REGEX = /^[\w\-.]*$/;
const NNID_PUNCTUATION_START_REGEX = /^[_\-.]/;
const NNID_PUNCTUATION_END_REGEX = /[_\-.]$/;
const NNID_PUNCTUATION_DUPLICATE_REGEX = /[_\-.]{2,}/;

// * This sucks
const PASSWORD_WORD_OR_NUMBER_REGEX = /(?=.*[a-zA-Z])(?=.*\d).*/;
const PASSWORD_WORD_OR_PUNCTUATION_REGEX = /(?=.*[a-zA-Z])(?=.*[_\-.]).*/;
const PASSWORD_NUMBER_OR_PUNCTUATION_REGEX = /(?=.*\d)(?=.*[_\-.]).*/;
const PASSWORD_REPEATED_CHARACTER_REGEX = /(.)\1\1/;

// * Checks if the input NNID username passes all validation rules
export function checkNNIDUsernameValid(username: string): boolean {
	return checkNNIDUsernameLength(username) && checkNNIDUsernameValidCharacters(username) && checkNNIDUsernamePunctuationStart(username) && checkNNIDUsernamePunctuationEnd(username) && checkNNIDUsernameDuplicate(username);
}

// * Ensures the NNID username meets the expected size requirements
export function checkNNIDUsernameLength(username: string): boolean {
	return checkNNIDUsernameMinLength(username) && checkNNIDUsernameMaxLength(username);
}

// * Ensures the NNID username is at least 6 characters long
export function checkNNIDUsernameMinLength(username: string): boolean {
	return username.length >= 6;
}

// * Ensures the NNID username is at most 16 characters long
export function checkNNIDUsernameMaxLength(username: string): boolean {
	return username.length <= 16;
}

// * Ensures the NNID username only contains valid characters
export function checkNNIDUsernameValidCharacters(username: string): boolean {
	return NNID_VALID_CHARACTERS_REGEX.test(username);
}

// * Ensures the NNID username does not start with a punctuation character
export function checkNNIDUsernamePunctuationStart(username: string): boolean {
	return !NNID_PUNCTUATION_START_REGEX.test(username);
}

// * Ensures the NNID username does not end with a punctuation character
export function checkNNIDUsernamePunctuationEnd(username: string): boolean {
	return !NNID_PUNCTUATION_END_REGEX.test(username);
}

// * Ensures the NNID username does not use two or more punctuation characters in a row
export function checkNNIDUsernameDuplicate(username: string): boolean {
	return !NNID_PUNCTUATION_DUPLICATE_REGEX.test(username);
}

// * Checks if the input NNID password passes all validation rules
export function checkNNIDPasswordValid(password: string): boolean {
	return checkNNIDPasswordLength(password) && checkNNIDPasswordAtLeast2CharacterGroups(password) && checkNNIDPasswordRepeatCharacters(password);
}

// * Ensures the NNID password meets the expected size requirements
export function checkNNIDPasswordLength(password: string): boolean {
	return checkNNIDPasswordMinLength(password) && checkNNIDPasswordMaxLength(password);
}

// * Ensures the NNID password is at least 6 characters long
export function checkNNIDPasswordMinLength(password: string): boolean {
	return password.length >= 6;
}

// * Ensures the NNID password is at most 16 characters long
export function checkNNIDPasswordMaxLength(password: string): boolean {
	return password.length <= 16;
}

// * Ensures the NNID password has a mix of letters, numbers, and/or punctuation characters.
// * Passwords must contain letters from at least 2 of the 3 groups (letters, numbers, and punctuation)
export function checkNNIDPasswordAtLeast2CharacterGroups(password: string): boolean {
	return PASSWORD_WORD_OR_NUMBER_REGEX.test(password) || PASSWORD_WORD_OR_PUNCTUATION_REGEX.test(password) || PASSWORD_NUMBER_OR_PUNCTUATION_REGEX.test(password);
}

// * Ensures the NNID password does not have 3 or more repeating characters
export function checkNNIDPasswordRepeatCharacters(password: string): boolean {
	return !PASSWORD_REPEATED_CHARACTER_REGEX.test(password);
}

export function nintendoPasswordHash(password: string, pid: number): string {
	const pidBuffer = Buffer.alloc(4);
	pidBuffer.writeUInt32LE(pid);

	const unpacked = Buffer.concat([
		pidBuffer,
		Buffer.from('\x02\x65\x43\x46'),
		Buffer.from(password)
	]);

	return crypto.createHash('sha256').update(unpacked).digest().toString('hex');
}

export function nintendoBase64Decode(encoded: string): Buffer {
	encoded = encoded.replaceAll('.', '+').replaceAll('-', '/').replaceAll('*', '=');
	return Buffer.from(encoded, 'base64');
}

export function nintendoBase64Encode(decoded: string | Buffer): string {
	const encoded = Buffer.from(decoded).toString('base64');
	return encoded.replaceAll('+', '.').replaceAll('/', '-').replaceAll('=', '*');
}

export function createServiceToken(server: HydratedServerDocument, options: ServiceTokenOptions): Buffer {
	const dataBuffer = Buffer.alloc(28);

	dataBuffer.writeUInt32BE(options.pid, 0);
	dataBuffer.writeBigUInt64BE(BigInt(parseInt(options.title_id, 16)), 4);
	dataBuffer.writeBigUInt64BE(BigInt(options.issued.getTime()), 12);
	dataBuffer.writeBigUInt64BE(BigInt(options.expires.getTime()), 20);

	// * Not using AES anymore but fuck it, it's here already
	// TODO - rename the AES field
	const hmac = crypto.createHmac('sha256', server.aes_key).update(dataBuffer).digest();

	return Buffer.concat([
		dataBuffer,
		hmac
	]);
}

export function fullUrl(request: express.Request): string {
	const protocol = request.protocol;
	const host = request.hostname;
	const opath = request.originalUrl;

	return `${protocol}://${host}${opath}`;
}

export async function uploadCDNAsset(bucket: string, key: string, data: Buffer, acl: ObjectCannedACL): Promise<void> {
	if (disabledFeatures.s3) {
		await writeLocalCDNFile(key, data);
	} else {
		await s3.putObject({
			Body: data,
			Key: key,
			Bucket: bucket,
			ACL: acl
		});
	}
}

export async function writeLocalCDNFile(key: string, data: Buffer): Promise<void> {
	const filePath = config.cdn.disk_path;
	const folder = path.dirname(filePath);

	await fs.ensureDir(folder);
	await fs.writeFile(filePath, data);
}

export function nascDateTime(): string {
	const now = new Date();

	const year = now.getFullYear();
	const month = (now.getMonth() + 1).toString().padStart(2, '0'); // * Months are zero-based
	const day = now.getDate().toString().padStart(2, '0');
	const hours = now.getHours().toString().padStart(2, '0');
	const minutes = now.getMinutes().toString().padStart(2, '0');
	const seconds = now.getSeconds().toString().padStart(2, '0');

	return `${year}${month}${day}${hours}${minutes}${seconds}`;
}

// * The original version of AccountManagementProtocol::NintendoCreateAccount on the friends server would use
// * the strKey value provided by the client to generate the uidhmac. This was thought to be correct, because of
// * a misunderstanding of how this value was actually used in NASC. In reality, the strKey value is ALWAYS sent
// * as c3ef03044c6937d30e6b179f610ea190 ("dummy" MD5 hashed 65,000 times). Because of this, ALL previous uidhmac
// * values generated before commit 4e6021b on the friends server are wrong. This is used to detect these older
// * values and send a custom error code so users know they need to repair their uidhmac
export function generateLegacyUIDHMAC(pid: number): string {
	const pidBuffer = Buffer.alloc(4);
	pidBuffer.writeUInt32LE(pid);

	const hmac = crypto.createHmac('md5', 'c3ef03044c6937d30e6b179f610ea190').update(pidBuffer);

	return hmac.digest('hex').substring(0, 8);
}

export function nascError(errorCode: string): URLSearchParams {
	return new URLSearchParams({
		retry: nintendoBase64Encode('1'),
		returncd: errorCode == 'null' ? errorCode : nintendoBase64Encode(errorCode),
		datetime: nintendoBase64Encode(nascDateTime())
	});
}

export async function sendConfirmationEmail(pnid: mongoose.HydratedDocument<IPNID, IPNIDMethods>): Promise<void> {
	const email = new CreateEmail()
		.addHeader('Hello {{pnid}}!', { pnid: pnid.username })
		.addParagraph('Please click the link below to confirm your e-mail address.')
		.addButton('Confirm email address', `${config.website_base}/account/verify-email?token=${pnid.identification.email_token}`)
		.addParagraph('You may also enter the following 6-digit code on your console:')
		.addButton(pnid.identification.email_code, '', false)
		.addParagraph('We hope you have fun using our services!');

	const options = {
		to: pnid.email.address,
		subject: '[Pretendo Network] Please confirm your email address',
		email
	};

	await sendMail(options);
}

export async function sendEmailConfirmedEmail(pnid: mongoose.HydratedDocument<IPNID, IPNIDMethods>): Promise<void> {
	const noticeEmail = new CreateEmail()
		.addHeader('Dear {{pnid}}!', { pnid: pnid.username })
		.addParagraph('Your email address has been confirmed.')
		.addParagraph('We hope you have fun on Pretendo Network!');

	const noticeOptions = {
		to: pnid.email.address,
		subject: '[Pretendo Network] Email address confirmed',
		email: noticeEmail
	};

	await sendMail(noticeOptions);

	if (pnid.email.history.length > 0) {
		// we can just grab the latest email update event, since it's guaranteed to be the relevant one (or the tokens wouldn't be valid)
		const emailUpdateEvent = pnid.email.history[0];

		const warningEmail = new CreateEmail()
			.addHeader('Dear {{pnid}},', { pnid: pnid.username })
			.addParagraph('your email address has been changed.')
			.addParagraph('If this wasn\'t you, contact [support@pretendo.network](mailto:support@pretendo.network).');

		const warningOptions = {
			to: emailUpdateEvent.old,
			subject: '[Pretendo Network] Email address changed',
			email: warningEmail
		};

		await sendMail(warningOptions);
	}
}

export async function sendPasswordResetNoticeEmail(pnid: mongoose.HydratedDocument<IPNID, IPNIDMethods>): Promise<void> {
	const noticeEmail = new CreateEmail()
		.addHeader('Dear {{pnid}},', { pnid: pnid.username })
		.addParagraph('your password has been changed.')
		.addParagraph('If this wasn\'t you, contact [support@pretendo.network](mailto:support@pretendo.network).');

	const noticeOptions = {
		to: pnid.email.address,
		subject: '[Pretendo Network] Password changed',
		email: noticeEmail
	};

	await sendMail(noticeOptions);
}

export async function sendEmailConfirmedParentalControlsEmail(pnid: mongoose.HydratedDocument<IPNID, IPNIDMethods>): Promise<void> {
	const email = new CreateEmail()
		.addHeader('Dear {{pnid}},', { pnid: pnid.username })
		.addParagraph('your email address has been confirmed for use with Parental Controls.');

	const options = {
		to: pnid.email.address,
		subject: '[Pretendo Network] Email address confirmed for Parental Controls',
		email
	};

	await sendMail(options);
}

export async function sendForgotPasswordEmail(pnid: mongoose.HydratedDocument<IPNID, IPNIDMethods>): Promise<void> {
	const token = crypto.randomBytes(36).toString('hex');

	await PasswordResetToken.create({
		token: crypto.createHash('sha256').update(token).digest('hex'),
		pid: pnid.pid,
		info: {
			system_type: SystemType.PasswordReset,
			token_type: TokenType.PasswordReset,
			title_id: BigInt(0),
			issued: new Date(),
			expires: new Date(Date.now() + (24 * 60 * 60 * 1000))
		}
	});

	const email = new CreateEmail()
		.addHeader('Dear {{pnid}},', { pnid: pnid.username })
		.addParagraph('a password reset has been requested from this account.')
		.addParagraph('If you did not request the password reset, please ignore this email. Otherwise, please click the link below to reset your password.')
		.addButton('Reset password', `${config.website_base}/account/reset-password?token=${encodeURIComponent(token)}`);

	const mailerOptions = {
		to: pnid.email.address,
		subject: '[Pretendo Network] Forgot Password',
		email
	};

	await sendMail(mailerOptions);
}

export async function sendPNIDDeletedEmail(emailAddress: string, username: string): Promise<void> {
	const deletionDate = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toLocaleString('en-US', {
		timeZone: 'UTC',
		weekday: 'long',
		year: 'numeric',
		month: 'long',
		day: 'numeric'
	});
	const email = new CreateEmail()
		.addHeader('Dear {{pnid}}.', { pnid: username })
		.addParagraph('Your PNID has been scheduled for deletion.')
		.addParagraph(`Your account and related data will be permanently deleted in 7 days (${deletionDate}). Note that this will not free the username associated with the account for use in future accounts.`)
		.addParagraph('You may restore your account at any time before the deletion date. To do so, email [restore-account@pretendo.network](mailto:restore-account@pretendo.network?subject=Requesting%20account%20restore&body=Please%20restore%20my%20account) from the email address used to register, with the subject "Requesting account restore" and your PNID username in the body. Requests must be submitted more than 24 hours before the deletion date, as after this point your data may be unrecoverable. For additional help, visit our [Forum](https://forum.pretendo.network/) or [Discord server](https://discord.pretendo.network/).')
		.addParagraph('If you have or have had an active tier subscription, your associated Stripe data (including payment info and invoices) will be permanently deleted on the deletion date and cannot be restored.')
		.addParagraph('No new charges will be made during the grace period, even if a renewal would normally occur. If your account is restored with an active subscription, you may need to resubscribe. If you notice unexpected charges during the grace period, please contact us via our [Forum](https://forum.pretendo.network/) or [Discord server](https://discord.pretendo.network/) before the deletion date.');

	const options = {
		to: emailAddress,
		subject: '[Pretendo Network] PNID Deletion',
		email
	};

	await sendMail(options);
}

export function makeSafeQs(query: ParsedQs): SafeQs {
	const entries = Object.entries(query);
	const output: SafeQs = {};

	for (const [key, value] of entries) {
		if (typeof value !== 'string') {
			// * ignore non-strings
			continue;
		}

		output[key] = value;
	}

	return output;
}

export function getValueFromQueryString(qs: ParsedQs, key: string): string | undefined {
	let property = qs[key];
	let value;

	if (property) {
		if (Array.isArray(property)) {
			property = property[0];
		}

		if (typeof property !== 'string') {
			property = makeSafeQs(<ParsedQs>property);
			value = (<SafeQs>property)[key];
		} else {
			value = <string>property;
		}
	}

	return value;
}

export function getValueFromHeaders(headers: IncomingHttpHeaders, key: string): string | undefined {
	let header = headers[key];
	let value;

	if (header) {
		if (!Array.isArray(header)) {
			header = header.split(', ');
		}

		value = header[0];
	}

	return value;
}

export function mapToObject(map: Map<any, any>): object {
	return Object.fromEntries(Array.from(map.entries(), ([k, v]) => v instanceof Map ? [k, mapToObject(v)] : [k, v]));
}

export function isValidBirthday(dateString: string): boolean {
	// * Birthdays MUST be in the format YYYY-MM-DD. This is how the
	// * console sends them, regardless of region

	// * Make sure general format is right
	const regex = /^\d{4}-\d{2}-\d{2}$/;
	if (!regex.test(dateString)) {
		return false;
	}

	// * Actually check that it's a valid date
	const parts = dateString.split('-');
	const year = parseInt(parts[0], 10);
	const month = parseInt(parts[1], 10);
	const day = parseInt(parts[2], 10);

	const today = new Date();
	const currentYear = today.getFullYear();
	const currentMonth = today.getMonth() + 1;
	const currentDay = today.getDate();

	// Check that date isn't in the future
	if (currentYear < year && currentMonth < month && currentDay < day) {
		return false;
	}

	if (year < 1900) {
		return false;
	}

	const date = new Date(year, month - 1, day);

	return date.getFullYear() === year && date.getMonth() === month - 1 && date.getDate() === day;
}

export function getAgeFromDate(dateString: string): number {
	if (!isValidBirthday(dateString)) {
		return -1;
	}

	const parts = dateString.split('-');
	const birthYear = parseInt(parts[0], 10);
	const birthMonth = parseInt(parts[1], 10);
	const birthDay = parseInt(parts[2], 10);

	const today = new Date();
	const currentYear = today.getFullYear();
	const currentMonth = today.getMonth() + 1;
	const currentDay = today.getDate();

	let age = currentYear - birthYear;

	// * Check if birthday has actually happened this year yet
	if (currentMonth < birthMonth || (currentMonth === birthMonth && currentDay < birthDay)) {
		age--;
	}

	return age;
}

export async function setupScheduledTasks(): Promise<void> {
	scheduledTask('0 2 * * *', 'check-account-deletions', checkMarkedDeletions);
}

export function isObject(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function scheduledTask(schedule: string, name: string, fn: () => void | Promise<void>): void {
	CronJob.from({
		cronTime: schedule,
		onTick: async () => {
			try {
				const result = fn();
				await result;
			} catch (err) {
				LOG_ERROR(`Error in schedule ${name}: ${err}`);
			}
		},
		start: true
	});

	LOG_SUCCESS(`Added schedule ${name} for ${schedule}`);
}

export function readPng(buffer: Buffer, options?: PNGParserOptions): Promise<PNG> {
	return new Promise((resolve, reject) => {
		new PNG(options).parse(buffer, (err, png) => (err ? reject(err) : resolve(png)));
	});
}
