import Fastify from 'fastify';
import { Pool } from 'pg';
import { createHash } from 'crypto';

const fastify = Fastify({ logger: true });

// Types
interface Output {
  address: string;
  value: number;
}

interface Input {
  txId: string;
  index: number;
}

interface Transaction {
  id: string;
  inputs: Array<Input>;
  outputs: Array<Output>;
}

interface Block {
  id: string;
  height: number;
  transactions: Array<Transaction>;
}

// Global variables
let pool: Pool;
let currentHeight = 0;

// Helper functions
function calculateBlockId(height: number, transactionIds: string[]): string {
  const combined = height + transactionIds.join('');
  return createHash('sha256').update(combined).digest('hex');
}

async function getCurrentHeight(): Promise<number> {
  const result = await pool.query('SELECT MAX(height) as max_height FROM blocks');
  return result.rows[0]?.max_height || 0;
}

async function validateInputsExist(inputs: Input[]): Promise<boolean> {
  for (const input of inputs) {
    const result = await pool.query(
      'SELECT 1 FROM transaction_outputs WHERE transaction_id = $1 AND output_index = $2',
      [input.txId, input.index]
    );
    if (result.rows.length === 0) {
      return false;
    }
  }
  return true;
}

async function getInputValue(input: Input): Promise<number> {
  const result = await pool.query(
    'SELECT value FROM transaction_outputs WHERE transaction_id = $1 AND output_index = $2',
    [input.txId, input.index]
  );
  return result.rows[0]?.value || 0;
}

async function updateAddressBalance(address: string, change: number) {
  await pool.query(
    `INSERT INTO address_balances (address, balance) 
     VALUES ($1, $2) 
     ON CONFLICT (address) 
     DO UPDATE SET balance = address_balances.balance + $2`,
    [address, change]
  );
}

async function processTransaction(transaction: Transaction, blockHeight: number) {
  // Process inputs (spend money)
  for (const input of transaction.inputs) {
    const inputValue = await getInputValue(input);
    const inputAddress = await getInputAddress(input);
    await updateAddressBalance(inputAddress, -inputValue);
  }

  // Process outputs (receive money)
  for (const output of transaction.outputs) {
    await updateAddressBalance(output.address, output.value);
  }

  // Store transaction outputs for future reference
  for (let i = 0; i < transaction.outputs.length; i++) {
    const output = transaction.outputs[i];
    await pool.query(
      'INSERT INTO transaction_outputs (transaction_id, output_index, address, value, block_height) VALUES ($1, $2, $3, $4, $5)',
      [transaction.id, i, output.address, output.value, blockHeight]
    );
  }
}

async function getInputAddress(input: Input): Promise<string> {
  const result = await pool.query(
    'SELECT address FROM transaction_outputs WHERE transaction_id = $1 AND output_index = $2',
    [input.txId, input.index]
  );
  return result.rows[0]?.address || '';
}

async function createTables(pool: Pool) {
  // Create blocks table
  await pool.query(`
    CREATE TABLE IF NOT EXISTS blocks (
      id TEXT PRIMARY KEY,
      height INTEGER UNIQUE NOT NULL,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    );
  `);

  // Create address balances table
  await pool.query(`
    CREATE TABLE IF NOT EXISTS address_balances (
      address TEXT PRIMARY KEY,
      balance BIGINT NOT NULL DEFAULT 0
    );
  `);

  // Create transaction outputs table (for UTXO tracking)
  await pool.query(`
    CREATE TABLE IF NOT EXISTS transaction_outputs (
      transaction_id TEXT NOT NULL,
      output_index INTEGER NOT NULL,
      address TEXT NOT NULL,
      value BIGINT NOT NULL,
      block_height INTEGER NOT NULL,
      PRIMARY KEY (transaction_id, output_index)
    );
  `);

  // Create rollback tracking table
  await pool.query(`
    CREATE TABLE IF NOT EXISTS rollback_log (
      id SERIAL PRIMARY KEY,
      from_height INTEGER NOT NULL,
      to_height INTEGER NOT NULL,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    );
  `);
}

// API Endpoints
fastify.post('/blocks', async (request, reply) => {
  try {
    const block = request.body as Block;
    
    // Validate block structure
    if (!block.id || !block.height || !Array.isArray(block.transactions)) {
      return reply.status(400).send({ error: 'Invalid block structure' });
    }

    // Get current height
    const currentHeight = await getCurrentHeight();
    
    // Validate height is exactly one unit higher
    if (block.height !== currentHeight + 1) {
      return reply.status(400).send({ 
        error: `Invalid height. Expected ${currentHeight + 1}, got ${block.height}` 
      });
    }

    // Validate block ID
    const transactionIds = block.transactions.map(tx => tx.id);
    const expectedBlockId = calculateBlockId(block.height, transactionIds);
    if (block.id !== expectedBlockId) {
      return reply.status(400).send({ 
        error: 'Invalid block ID. Expected: ' + expectedBlockId 
      });
    }

    // Validate each transaction
    for (const transaction of block.transactions) {
      // Validate inputs exist
      if (transaction.inputs.length > 0) {
        const inputsExist = await validateInputsExist(transaction.inputs);
        if (!inputsExist) {
          return reply.status(400).send({ 
            error: `Invalid input reference in transaction ${transaction.id}` 
          });
        }
      }

      // Calculate input and output totals
      let inputTotal = 0;
      for (const input of transaction.inputs) {
        inputTotal += await getInputValue(input);
      }

      let outputTotal = 0;
      for (const output of transaction.outputs) {
        outputTotal += output.value;
      }

      // Validate input/output balance
      if (inputTotal !== outputTotal) {
        return reply.status(400).send({ 
          error: `Input/output mismatch in transaction ${transaction.id}. Inputs: ${inputTotal}, Outputs: ${outputTotal}` 
        });
      }
    }

    // Process the block
    await pool.query('BEGIN');
    
    try {
      // Store block
      await pool.query(
        'INSERT INTO blocks (id, height) VALUES ($1, $2)',
        [block.id, block.height]
      );

      // Process all transactions
      for (const transaction of block.transactions) {
        await processTransaction(transaction, block.height);
      }

      await pool.query('COMMIT');
      
      return reply.send({ 
        success: true, 
        message: `Block ${block.height} processed successfully` 
      });
    } catch (error) {
      await pool.query('ROLLBACK');
      throw error;
    }
  } catch (error) {
    fastify.log.error(error);
    return reply.status(500).send({ error: 'Internal server error' });
  }
});

fastify.get('/balance/:address', async (request, reply) => {
  try {
    const { address } = request.params as { address: string };
    
    const result = await pool.query(
      'SELECT balance FROM address_balances WHERE address = $1',
      [address]
    );

    const balance = result.rows[0]?.balance || 0;
    return reply.send({ address, balance });
  } catch (error) {
    fastify.log.error(error);
    return reply.status(500).send({ error: 'Internal server error' });
  }
});

fastify.post('/rollback', async (request, reply) => {
  try {
    const { height } = request.query as { height: string };
    const targetHeight = parseInt(height);
    
    if (isNaN(targetHeight) || targetHeight < 0) {
      return reply.status(400).send({ error: 'Invalid height parameter' });
    }

    const currentHeight = await getCurrentHeight();
    
    if (targetHeight >= currentHeight) {
      return reply.status(400).send({ 
        error: `Cannot rollback to height ${targetHeight}. Current height is ${currentHeight}` 
      });
    }

    if (currentHeight - targetHeight > 2000) {
      return reply.status(400).send({ 
        error: 'Rollback distance exceeds maximum allowed (2000 blocks)' 
      });
    }

    // Get blocks to rollback
    const blocksToRollback = await pool.query(
      'SELECT * FROM blocks WHERE height > $1 ORDER BY height DESC',
      [targetHeight]
    );

    await pool.query('BEGIN');
    
    try {
      // Process rollback for each block (in reverse order)
      for (const block of blocksToRollback.rows) {
        // Get all transaction outputs that were created in this block
        const transactionOutputs = await pool.query(
          'SELECT * FROM transaction_outputs WHERE block_height = $1',
          [block.height]
        );

        // Reverse the outputs (subtract from addresses)
        for (const output of transactionOutputs.rows) {
          await updateAddressBalance(output.address, -output.value);
        }

        // Remove transaction outputs for this block
        await pool.query(
          'DELETE FROM transaction_outputs WHERE block_height = $1',
          [block.height]
        );

        // Remove the block
        await pool.query('DELETE FROM blocks WHERE id = $1', [block.id]);
      }

      // Log rollback
      await pool.query(
        'INSERT INTO rollback_log (from_height, to_height) VALUES ($1, $2)',
        [currentHeight, targetHeight]
      );

      await pool.query('COMMIT');
      
      return reply.send({ 
        success: true, 
        message: `Rolled back to height ${targetHeight}` 
      });
    } catch (error) {
      await pool.query('ROLLBACK');
      throw error;
    }
  } catch (error) {
    fastify.log.error(error);
    return reply.status(500).send({ error: 'Internal server error' });
  }
});

async function bootstrap() {
  console.log('Bootstrapping...');
  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl) {
    throw new Error('DATABASE_URL is required');
  }

  pool = new Pool({
    connectionString: databaseUrl
  });

  await createTables(pool);
  
  // Initialize current height
  currentHeight = await getCurrentHeight();
  console.log(`Current blockchain height: ${currentHeight}`);
}

try {
  await bootstrap();
  await fastify.listen({
    port: 3000,
    host: '0.0.0.0'
  })
  console.log('Server listening on port 3000');
} catch (err) {
  fastify.log.error(err)
  process.exit(1)
};