import crypto from 'node:crypto';
import express from 'express';
import busboy from 'busboy';
import { uploadCDNAsset } from '@/util';
import { config } from '@/config-manager';

const router = express.Router();

function multipartParser(request: express.Request, response: express.Response, next: express.NextFunction): void {
	let parser: busboy.Busboy;

	try {
		parser = busboy({
			headers: request.headers,
			defCharset: 'latin1',
			limits: {
				fieldSize: Infinity
			}
		});
	} catch {
		return next();
	}

	const files: Record<string, Buffer> = {};
	let finished = false;

	parser.on('field', (name, value) => {
		files[name] = Buffer.from(value, 'latin1');
	});

	parser.on('file', (name, stream) => {
		const chunks: Buffer[] = [];

		stream.on('data', (chunk: Buffer) => {
			chunks.push(chunk);
		});

		stream.on('end', () => {
			files[name] = Buffer.concat(chunks);
		});
	});

	parser.on('close', () => {
		if (finished) {
			return;
		}

		finished = true;
		request.files = files;
		next();
	});

	parser.on('error', () => {
		if (finished) {
			return;
		}

		finished = true;
		request.unpipe(parser);
		response.sendStatus(400);
	});

	request.pipe(parser);
}

router.post('/upload', multipartParser, async (request: express.Request, response: express.Response): Promise<void> => {
	if (!request.files) {
		response.sendStatus(500);
		return;
	}

	const bucket = request.files.bucket.toString();
	const key = request.files.key.toString();
	const file = request.files.file;
	const acl = request.files.acl.toString();
	const pid = request.files.pid.toString();
	const date = request.files.date.toString();
	const signature = request.files.signature.toString();

	// * Signatures only good for 1 minute
	const minute = 1000 * 60;
	const minuteAgo = Date.now() - minute;

	if (Number(date) < Math.floor(minuteAgo / 1000)) {
		response.sendStatus(400);
		return;
	}

	const data = `${pid}${bucket}${key}${date}`;

	const hmac = crypto.createHmac('sha256', config.datastore.signature_secret).update(data).digest('hex');

	console.log(hmac, signature);

	if (hmac !== signature) {
		response.sendStatus(400);
		return;
	}

	await uploadCDNAsset(bucket, key, file, acl);
	response.sendStatus(200);
});

export default router;
