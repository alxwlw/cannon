import Debug from 'debug';
import _ from 'lodash';
import * as viem from 'viem';
import { z } from 'zod';
import { generateRouter } from '@usecannon/router';
import { deployViaArachnid } from '../create2';
import { mergeTemplateAccesses } from '../access-recorder';
import { routerSchema } from '../schemas';
import { ContractMap } from '../types';
import { ConfirmedTransaction, sendConfirmed } from '../send';
import {
  encodeDeployData,
  getContractDefinitionFromPath,
  removeConstructorFromAbi,
  getMergedAbiFromContractPaths,
} from '../util';
import { template } from '../utils/template';
import { compileContract } from '../utils/compile';
import { CannonAction } from '../actions';

const debug = Debug('cannon:builder:router');

/**
 *  Available properties for router operation
 *  @public
 *  @group Router
 */
export type Config = z.infer<typeof routerSchema>;

// ensure the specified contract is already deployed
// if not deployed, deploy the specified hardhat contract with specfied options, export
// address, abi, etc.
// if already deployed, reexport deployment options for usage downstream and exit with no changes
const routerStep = {
  label: 'router',

  validate: routerSchema,

  async getState(runtime, ctx, config, packageState) {
    const newConfig = this.configInject(ctx, config, packageState);

    const contractAbis: { [contractName: string]: viem.Abi } = {};
    const contractAddresses: { [contractName: string]: string } = {};

    for (const n of newConfig.contracts) {
      const contract = getContractDefinitionFromPath(ctx, n);
      if (!contract) {
        throw new Error(`contract not found: ${n}`);
      }

      contractAbis[n] = contract.abi;
      contractAddresses[n] = contract.address;
    }

    return [
      [
        contractAbis,
        contractAddresses,
        [
          newConfig.salt,
          newConfig.overrides,
          newConfig.includeReceive,
          newConfig.includeDiamondCompatibility,
          newConfig.highlight,
          newConfig.create2,
        ],
      ],
      [
        contractAbis,
        contractAddresses,
        [
          newConfig.salt,
          newConfig.overrides,
          newConfig.includeReceive,
          newConfig.includeDiamondCompatibility,
          newConfig.highlight,
        ],
      ],
      {
        contractAbis,
        contractAddresses,
        config: newConfig,
      },
      {
        contractAbis,
        contractAddresses,
        config: _.omit(newConfig, 'includeDiamondCompatibility'),
      },
      {
        contractAbis,
        contractAddresses,
        config: _.omit(newConfig, 'includeReceive', 'includeDiamondCompatibility'),
      },
    ];
  },

  configInject(ctx, config) {
    config = _.cloneDeep(config);

    config.contracts = _.map(config.contracts, (n) => template(n, ctx));

    if (config.from) {
      config.from = template(config.from, ctx);
    }

    if (config.salt) {
      config.salt = template(config.salt, ctx);
    }

    if (config.create2) {
      // template the address if its a string
      if (typeof config.create2 === 'string') {
        config.create2 = template(config.create2, ctx);
      }
    }

    if (config?.overrides?.gasLimit) {
      config.overrides.gasLimit = template(config.overrides.gasLimit, ctx);
    }

    if (_.isUndefined(config.includeDiamondCompatibility)) {
      config.includeDiamondCompatibility = true;
    }

    return config;
  },

  getInputs(config, engine) {
    let accesses = engine.computeTemplateAccesses(config.from);
    accesses = mergeTemplateAccesses(accesses, engine.computeTemplateAccesses(config.salt));
    accesses = mergeTemplateAccesses(
      accesses,
      engine.computeTemplateAccesses(typeof config.create2 === 'string' ? config.create2 : '')
    );
    accesses.accesses.push(
      ...config.contracts.map((c) => (c.includes('.') ? `imports.${c.split('.')[0]}` : `contracts.${c}`))
    );

    if (config?.overrides) {
      accesses = mergeTemplateAccesses(accesses, engine.computeTemplateAccesses(config.overrides.gasLimit));
    }

    return accesses;
  },

  getOutputs(_, packageState) {
    const name = packageState.currentLabel.split('.')[1];
    return [`contracts.${name}`, name];
  },

  async exec(runtime, ctx, config, packageState) {
    debug('exec', config);

    const contracts = config.contracts.map((n) => {
      const contract = getContractDefinitionFromPath(ctx, n);
      if (!contract) {
        throw new Error(`contract not found: ${n}`);
      }

      const contractName = n.replace('.', '_'); // Use step name, and replace '.' in case is pointing to an import.

      return {
        constructorArgs: contract.constructorArgs,
        abi: contract.abi,
        deployedAddress: contract.address ? viem.getAddress(contract.address) : contract.address, // Make sure address is checksum encoded
        deployTxnHash: contract.deployTxnHash,
        deployTxnBlockNumber: '',
        deployTimestamp: '',
        contractName: contractName,
        sourceName: contract.sourceName,
        contractFullyQualifiedName: `${contract.sourceName}:${contractName}`,
      };
    });

    const contractName = packageState.currentLabel.slice('router.'.length);

    const sourceCode = generateRouter({
      contractName,
      contracts: contracts as any,
      canReceivePlainETH: config.includeReceive,
      hasDiamondCompat: config.includeDiamondCompatibility,
    });

    debug('router source code', sourceCode);

    const { input: inputData, output: solidityInfo } = await compileContract(contractName, sourceCode);

    const diamondFacetCompatAbi = viem.parseAbi([
      'function facets() pure returns ((address facetAddress, bytes4[] functionSelectors)[])',
      'function facetFunctionSelectors(address facet) pure returns (bytes4[] functionSelectors)',
      'function facetAddresses() pure returns (address[] addresses)',
      'function facetAddress(bytes4 functionSelector) pure returns (address)',
      'function emitDiamondCutEvent() returns (bool)',
    ]);

    // the ABI is entirely based on the fallback call so we have to generate ABI here
    // TODO: possible if the user includes their own diamond contracts, they could clash with the abi we are adding here for diamond.
    // they will need to turn off diamond compat in that case
    const routableAbi = [
      ...(config.includeDiamondCompatibility ? diamondFacetCompatAbi : []),
      ...getMergedAbiFromContractPaths(ctx, config.contracts),
    ];

    // remove constructor from ABI, we don't need it
    const abi = removeConstructorFromAbi(routableAbi);

    runtime.reportContractArtifact(`${contractName}.sol:${contractName}`, {
      contractName,
      sourceName: `${contractName}.sol`,
      abi,
      bytecode: solidityInfo.bytecode as viem.Hex,
      deployedBytecode: solidityInfo.deployedBytecode,
      linkReferences: {},
      source: {
        solcVersion: solidityInfo.solcVersion,
        input: JSON.stringify(inputData),
      },
    });

    const txn = {
      data: encodeDeployData({
        abi: solidityInfo.abi,
        bytecode: solidityInfo.bytecode as viem.Hex,
        args: [],
      }),
    };

    let confirmed: ConfirmedTransaction | null;
    let deployAddress: viem.Address;

    if (config.create2) {
      const created = await deployViaArachnid(runtime, {
        create2: config.create2,
        salt: config.salt || '',
        initcode: txn.data,
        signer: { from: config.from, seed: { txn, salt: config.salt } },
        gasLimit: config.overrides?.gasLimit,
        ifExists: config.ifExists === 'continue' ? 'continue' : 'fail',
      });
      confirmed = created.confirmed;
      deployAddress = created.address;
    } else {
      confirmed = await sendConfirmed(
        runtime,
        { from: config.from, seed: { txn, salt: config.salt } },
        txn,
        config.overrides?.gasLimit
      );
      deployAddress = confirmed.receipt.contractAddress!;
    }

    const receipt = confirmed?.receipt ?? null;
    const block = confirmed?.block ?? null;

    return {
      contracts: {
        [contractName]: {
          address: deployAddress,
          abi: routableAbi,
          deployedOn: packageState.currentLabel,
          deployTxnHash: receipt?.transactionHash || '',
          deployTxnBlockNumber: receipt?.blockNumber?.toString() || '',
          deployTimestamp: block?.timestamp?.toString() || '',
          contractName,
          sourceName: contractName + '.sol',
          highlight: config.highlight,
          gasUsed: Number(receipt?.gasUsed || '0'),
          gasCost: receipt?.effectiveGasPrice?.toString() || '0',
        },
      } as ContractMap,
    };
  },
} satisfies CannonAction<Config>;

export default routerStep;
